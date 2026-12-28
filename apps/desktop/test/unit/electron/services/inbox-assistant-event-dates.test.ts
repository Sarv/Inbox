import type { EmailRecord, FolderRecord, SearchQuery } from '@sarvinbox/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { INCOMPLETE_SEARCH_WARNING, OMITTED_WARNING, planInboxAssistantSearch, type InboxAssistantSearchPlan } from '../../../../electron/services/inbox-assistant-answer';
import { inboxAssistantRunSummary } from '../../../../electron/services/inbox-assistant-diagnostics';
import { researchInboxAssistant, type AssistantResearchMailbox, type AssistantResearchStorage } from '../../../../electron/services/inbox-assistant-retrieval';
import type { InboxAssistantAccount, InboxAssistantRunDiagnostics } from '../../../../src/types/inbox-assistant';
import { createAssistantHarness, HARNESS_ACCOUNTS, lastToolResult, NO_FACTS, type AgentReply, type AssistantHarness, type ScriptedAI } from '../../../helpers/assistant-harness';
import { emailRecord } from '../../../helpers/email-fixtures';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(1_500) });

// Deep search for a question about an EVENT ("the meeting with Anthropic
// yesterday"). Reported 2026-12-22 (Asia/Kolkata): the event's date was used as
// the mail's date, so the Google Calendar reminder that arrived on 2026-12-20
// was never searched and the agent answered that no such mail exists. These
// pin the event/mail distinction, the widening to all dates when the weeks
// around the event hold nothing, the bounds every search keeps, and the
// coverage an answer needs before it may say "not found".

const ACCOUNT: InboxAssistantAccount = { id: 'primary', email: 'rc@sarv.example' };
const QUESTION = 'What time was the meeting with Anthropic yesterday, December 21, 2026?';
const OPTIONS = { nowMs: Date.parse('2026-12-22T10:00:00+05:30'), timeZone: 'Asia/Kolkata' };
const at = (iso: string) => Date.parse(iso) / 1000;

const INBOX: FolderRecord = {
  id: 'f-inbox', name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox', parentId: null, uidValidity: 1,
  lastSyncUid: null, lastSyncTime: null, totalCount: 0, unreadCount: 0, subscribed: true, createdAt: 0, updatedAt: 0,
};

function received(id: string, over: Partial<EmailRecord> = {}): EmailRecord {
  return emailRecord({ id, threadId: `t-${id}`, folderId: INBOX.id, tags: '|INBOX|', fromAddress: 'someone@example.test',
    toAddress: ACCOUNT.email, subject: `Subject ${id}`, cleanBody: `${id} body`, rawBody: `<p>${id} body</p>`, contentType: 'html', ...over });
}

/** The Google Calendar reminder from the report: received the day before the meeting it describes. */
const REMINDER = received('reminder', {
  fromAddress: 'calendar-notification@google.com', fromName: 'Google Calendar', date: at('2026-12-20T15:30:00+05:30'),
  subject: 'Reminder: Meeting with Anthropic @ Mon Dec 21, 2026 3:30pm - 3:50pm (IST) (rc@sarv.example)',
  cleanBody: 'Meeting with Anthropic. Monday Dec 21, 2026 3:30pm – 3:50pm India Standard Time - Kolkata.',
  rawBody: '<p>Meeting with Anthropic. Monday Dec 21, 2026 3:30pm – 3:50pm India Standard Time - Kolkata.</p>',
});

/**
 * Storage as the real search behaves where it matters here: every word of the
 * query (prefix, AND), the date bounds and the row limit, newest first.
 */
function mailbox(records: EmailRecord[], folders: FolderRecord[] = [INBOX]): AssistantResearchMailbox & { requests: SearchQuery[] } {
  const byId = new Map(records.map(email => [email.id, email]));
  const requests: SearchQuery[] = [];
  const storage: AssistantResearchStorage = {
    getFolders: vi.fn(async () => folders),
    getContacts: vi.fn(async () => []),
    getEmail: vi.fn(async (id: string) => byId.get(id) ?? null),
    getAttachments: vi.fn(async () => []),
    getEmailsByThread: vi.fn(async (threadId: string) => records.filter(email => email.threadId === threadId)),
    searchEmails: vi.fn(async (request: SearchQuery) => {
      requests.push(request);
      const words = (request.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      return records.filter(email => {
        const text = `${email.subject} ${email.cleanBody} ${email.fromAddress} ${email.fromName ?? ''}`.toLowerCase();
        return words.every(word => text.includes(word))
          && (request.dateFrom === undefined || email.date >= request.dateFrom)
          && (request.dateTo === undefined || email.date <= request.dateTo);
      }).sort((a, b) => b.date - a.date).slice(0, request.limit);
    }),
  };
  return { storage, aliases: [], requests };
}

async function research(records: EmailRecord[], question = QUESTION, model?: Record<string, unknown>, folders?: FolderRecord[]) {
  const box = mailbox(records, folders);
  const diagnostics: InboxAssistantRunDiagnostics = {} as InboxAssistantRunDiagnostics;
  const plan: InboxAssistantSearchPlan = await planInboxAssistantSearch(question,
    model ? vi.fn().mockResolvedValue(JSON.stringify(model)) : vi.fn().mockRejectedValue(new Error('no provider')), OPTIONS);
  const result = await researchInboxAssistant([ACCOUNT], plan, { openMailbox: vi.fn(async () => box), readAttachment: vi.fn() }, undefined, { diagnostics });
  return { ...result, plan, box, diagnostics };
}

describe('a question about a meeting on a date', () => {
  // Breaks: the 2026-12-22 report itself. The reminder that arrived the day
  // before the meeting is filtered out by the meeting's date.
  it('finds the reminder that arrived before the meeting', async () => {
    const { evidence, box, plan } = await research([REMINDER]);
    expect(evidence.map(item => item.emailId)).toEqual(['reminder']);
    expect(evidence[0]!.text).toContain('3:30pm');
    expect(plan.scope?.dateSubject).toBe('event');
    // Every search reached back far enough to include it.
    expect(box.requests.length).toBeGreaterThan(0);
    for (const request of box.requests) expect(request.dateFrom!).toBeLessThanOrEqual(REMINDER.date);
  });

  // Breaks: the planner model, told the user named a date, sets after/before to
  // the meeting's day, and that filter excludes the reminder again.
  it('ignores a mail-date filter the model planned from the meeting\'s date', async () => {
    const { evidence, plan } = await research([REMINDER], QUESTION, {
      queries: ['Anthropic meeting'], entityTerms: ['Anthropic'], intent: 'all', quoteIntent: false,
      filters: { after: '2026-12-21', before: '2026-12-22' },
    });
    expect(plan.filters.after).toBeUndefined();
    expect(plan.filters.before).toBeUndefined();
    expect(evidence.map(item => item.emailId)).toEqual(['reminder']);
  });

  // Breaks: newer mail that merely falls in the searched weeks outranks the
  // email that names the meeting's day, and pushes it out of the answer.
  it('ranks mail that names the event\'s day above newer mail about other meetings', async () => {
    const later = Array.from({ length: 30 }, (_, index) => received(`later-${index}`, {
      subject: `Anthropic meeting notes, week ${index}`, cleanBody: 'Notes from an Anthropic meeting.', rawBody: '<p>Notes from an Anthropic meeting.</p>',
      date: at('2026-12-22T09:00:00+05:30') - index * 60,
    }));
    const { evidence } = await research([...later, REMINDER]);
    expect(evidence[0]!.emailId).toBe('reminder');
  });

  // Breaks: a calendar invitation whose subject has no meeting word ("Anthropic
  // <> Sarv sync") is turned away because it does not say "meeting".
  it('counts calendar data as a meeting whatever its subject says', async () => {
    const invite = received('invite', { subject: 'Anthropic <> Sarv sync', date: at('2026-12-10T12:00:00+05:30'),
      cleanBody: 'Anthropic and Sarv.', rawBody: '<p>Anthropic and Sarv.</p>',
      calendarIcs: 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;TZID=Asia/Kolkata:20261221T153000\r\nSUMMARY:Anthropic <> Sarv sync\r\nEND:VEVENT\r\nEND:VCALENDAR' });
    const { evidence } = await research([invite]);
    expect(evidence.map(item => item.emailId)).toEqual(['invite']);
  });

  // Breaks: an invitation sent months ahead is outside the first window, and the
  // answer says no mail exists instead of looking further.
  it('searches every date once when the weeks around the event hold nothing, and says so', async () => {
    const early = received('early', { ...REMINDER, id: 'early', threadId: 't-early', date: at('2026-08-01T10:00:00+05:30'),
      subject: 'Invitation: Meeting with Anthropic @ Mon Dec 21, 2026 3:30pm' });
    const { evidence, box, coverage, diagnostics, plan } = await research([early]);
    expect(evidence.map(item => item.emailId)).toEqual(['early']);
    const bounded = box.requests.filter(request => request.dateFrom !== undefined);
    const anyDate = box.requests.filter(request => request.dateFrom === undefined && request.dateTo === undefined);
    expect(bounded.length).toBeGreaterThan(0);
    expect(anyDate.length).toBeGreaterThan(0);
    // The wide pass comes after the bounded one, never instead of it.
    const lastBounded = box.requests.map(request => request.dateFrom !== undefined).lastIndexOf(true);
    expect(box.requests.findIndex(request => request.dateFrom === undefined)).toBeGreaterThan(lastBounded);
    expect(coverage[0]!.warnings[0]).toBe(`Nothing matched in mail dated ${plan.scope!.timeWindow!.label.replace(/;.*$/, '')}, so mail of every date was searched.`);
    expect(diagnostics.searchBroadened).toEqual(['event_dates']);
  });

  // Breaks: widening runs again and again, or without the row limit, so one
  // question scans the whole mailbox repeatedly.
  it('keeps every search bounded, widens at most once, and reports a full page as a limit', async () => {
    const noise = Array.from({ length: 80 }, (_, index) => received(`noise-${index}`, {
      subject: `Anthropic newsletter ${index}`, cleanBody: 'Anthropic product news.', rawBody: '<p>Anthropic product news.</p>',
      date: at('2026-12-15T10:00:00+05:30') - index * 3600,
    }));
    const { evidence, box, coverage, diagnostics } = await research(noise);
    // Since 2026-12-22, newsletters that name the company but read as no
    // meeting are shown as labelled closest matches, only after mail of every
    // date was searched for the meeting itself (before, nothing was shown).
    expect(evidence.every(item => item.subject?.startsWith('Anthropic newsletter'))).toBe(true);
    expect(coverage[0]!.warnings.join('\n')).toContain('reads as a meeting, call or invitation');
    for (const request of box.requests) expect(request.limit).toBe(61);
    expect(box.requests.length).toBeLessThanOrEqual(3 * 48);
    expect(new Set(box.requests.map(request => request.dateFrom === undefined)).size).toBe(2);
    expect(diagnostics.searchBroadened).toEqual(['event_dates', 'meeting_words']);
    expect(coverage[0]!.truncated).toBe(true);
  });

  // Breaks: older mail still downloading leaves no trace in the coverage, so an
  // empty result reads as a complete one.
  // Changed 2026-12-22: recorded, no longer said under every answer; the agent searches the server instead.
  it('records that older mail is still synchronizing without a remark for the answer', async () => {
    const { coverage } = await research([], QUESTION, undefined, [{ ...INBOX, backfillComplete: false }]);
    expect(coverage[0]!.syncIncomplete).toBe(true);
    expect(coverage[0]!.warnings.filter(warning => /synchroniz/i.test(warning))).toEqual([]);
    const complete = await research([], QUESTION, undefined, [{ ...INBOX, backfillComplete: true }]);
    expect(complete.coverage[0]!.syncIncomplete).toBeUndefined();
  });
});

describe('a question about mail on a date', () => {
  const INVITE_YESTERDAY = received('invite-yesterday', { subject: 'Invitation: Meeting with Anthropic', date: at('2026-12-21T11:00:00+05:30'),
    cleanBody: 'You are invited to a meeting with Anthropic.', rawBody: '<p>You are invited to a meeting with Anthropic.</p>' });

  // Breaks: "invites I received yesterday" lists mail from the day before too,
  // or widens to every date when yesterday had none.
  it('still filters by the mail\'s own date and never widens', async () => {
    const { evidence, box, plan } = await research([REMINDER, INVITE_YESTERDAY], 'Which meeting invites from Anthropic did I receive yesterday?');
    expect(plan.scope?.dateSubject).toBe('message');
    expect(evidence.map(item => item.emailId)).toEqual(['invite-yesterday']);
    const start = at('2026-12-21T00:00:00+05:30');
    for (const request of box.requests) expect(request).toMatchObject({ dateFrom: start, dateTo: at('2026-12-22T00:00:00+05:30') - 1 });

    const none = await research([REMINDER], 'Which meeting invites from Anthropic did I receive yesterday?');
    expect(none.evidence).toEqual([]);
    expect(none.box.requests.every(request => request.dateFrom === start)).toBe(true);
    expect(none.diagnostics.searchBroadened).toBeUndefined();
  });
});

describe('the reported question, end to end', () => {
  const NOW = Date.parse('2026-12-22T10:00:00+05:30');
  let harness: AssistantHarness | undefined;
  afterEach(async () => { await harness?.close(); harness = undefined; });

  const call = (name: string, args: Record<string, unknown>): AgentReply => ({ tools: [{ name, arguments: args }] });
  /** A planner that makes the mistake the report showed: the meeting's day as the mail's dates. */
  const misdatingPlanner: ScriptedAI = (_prompt, purpose) => purpose === 'plan'
    ? JSON.stringify({ queries: ['Anthropic meeting'], entityTerms: ['Anthropic'], intent: 'all', quoteIntent: false, filters: { after: '2026-12-21', before: '2026-12-22' } })
    : NO_FACTS;
  /** Every folder of every harness account marked as fully downloaded, or not. */
  const backfilled = (complete: boolean) => {
    for (const account of HARNESS_ACCOUNTS) harness!.mailbox(account.id).run('UPDATE folders SET backfill_complete = ?', complete ? 1 : 0);
  };

  // Breaks: the 2026-12-22 report, through the real agent loop, planner,
  // retrieval and account databases: the reminder received 2026-12-20 is found
  // and the meeting's time is answered from it.
  it('answers the meeting time from the reminder received the day before', async () => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: misdatingPlanner });
    await harness.mail('primary', 't-reminder', { id: 'reminder', fromAddress: REMINDER.fromAddress, fromName: 'Google Calendar',
      subject: REMINDER.subject, cleanBody: REMINDER.cleanBody, rawBody: REMINDER.rawBody, date: REMINDER.date });
    let shown = '';
    harness.agent = turn => {
      if (turn.call === 1) return call('deep_search', { question: QUESTION });
      shown = lastToolResult(turn);
      const id = /Source: (S\d+)/.exec(shown)?.[1] ?? 'S1';
      return call('answer', { facts: [{ text: 'The meeting with Anthropic was on Dec 21, 2026, 3:30pm – 3:50pm IST.', sourceIds: [id],
        quotes: [{ sourceId: id, text: 'Meeting with Anthropic. Monday Dec 21, 2026 3:30pm – 3:50pm India Standard Time' }] }] });
    };
    const exchange = await harness.ask(QUESTION);
    expect(shown).toContain('Reminder: Meeting with Anthropic');
    expect(exchange.answer.sourceStatus).toBe('verified');
    expect(exchange.answer.text).toContain('3:30pm – 3:50pm IST');
    expect(exchange.answer.warnings).not.toContain(INCOMPLETE_SEARCH_WARNING);
    expect(exchange.diagnostics?.plan).toMatchObject({ dateSubject: 'event', timeWindow: true });
    expect(exchange.diagnostics?.plan?.filters).not.toContain('after');
  });

  // Breaks: an empty answer from a search that could not see all the mail (older
  // mail still downloading) says flatly that the mail is not there.
  it('does not answer a definitive "not found" while older mail is still synchronizing', async () => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: misdatingPlanner });
    backfilled(false);
    harness.agent = turn => turn.call === 1 ? call('deep_search', { question: QUESTION }) : call('answer', { facts: [] });
    const exchange = await harness.ask(QUESTION);
    expect(exchange.answer.text).toMatch(/^I did not find supporting mail in the mail searched so far\./);
    // The notes are in the activity panel, not below the answer.
    expect(exchange.answer.text).toContain('View activity says why');
    expect(exchange.answer.warnings).toContain(INCOMPLETE_SEARCH_WARNING);
    expect(exchange.answer.warnings.some(warning => warning.endsWith('so mail of every date was searched.'))).toBe(true);
    expect(exchange.answer.coverage[0]!.syncIncomplete).toBe(true);
  });

  // Breaks: the agent says "not found, older mail is still synchronizing" instead of
  // searching the mail server itself (reported 2026-12-22).
  it('sends the agent to the mail server before it may say "not found"', async () => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: misdatingPlanner });
    backfilled(false);
    const searchServer = vi.fn(async () => ({ matched: 0, downloaded: 0, emailIds: [] }));
    harness.deps.searchServer = searchServer;
    let asked = '';
    harness.agent = turn => {
      const text = JSON.stringify(turn.messages);
      if (turn.call === 1) return call('search_mail', { text: 'Anthropic' });
      if (turn.call === 2) return call('answer', { facts: [], message: 'I did not find it.' });
      if (turn.call === 3) { asked = text; return call('search_server', { from: 'Anthropic' }); }
      return call('answer', { facts: [], message: 'I did not find it.' });
    };
    const exchange = await harness.ask(QUESTION);
    expect(asked).toContain('was not searched. If the user asked for something you did not find, call search_server');
    expect(searchServer).toHaveBeenCalled();
    // The server was searched in full, so nothing is hedged.
    expect(exchange.answer.text).toBe('I did not find it.');
    expect(exchange.answer.warnings).not.toContain(INCOMPLETE_SEARCH_WARNING);
  });

  // Breaks: an agent that repeats its answer is sent round again and again.
  it('suggests the server once, and accepts the answer after that', async () => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: misdatingPlanner });
    backfilled(false);
    harness.deps.searchServer = vi.fn(async () => null);
    let turns = 0;
    harness.agent = turn => { turns++; return turn.call === 1 ? call('search_mail', { text: 'Anthropic' }) : call('answer', { facts: [], message: 'I did not find it.' }); };
    const exchange = await harness.ask(QUESTION);
    expect(turns).toBe(3);
    expect(harness.deps.searchServer).not.toHaveBeenCalled();
    expect(exchange.answer.warnings).toContain(INCOMPLETE_SEARCH_WARNING);
  });

  // Breaks: an answer from the calendar has no email to open, or links to the
  // wrong meeting when its quote fits more than one.
  it('links a calendar answer to the one invitation it came from', async () => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: misdatingPlanner });
    const start = Date.parse('2026-12-21T15:30:00+05:30');
    for (const [id, title] of [['i1', 'Chat with Kevin'], ['i2', 'Budget']] as const) await harness.mail('primary', id, { id, subject: `Invitation: ${title}` });
    harness.deps.calendarEvents = () => (['i1', 'i2'] as const).map((emailId, index) => ({ accountId: 'primary', emailId, organizer: 'k@a.example', response: 'needs-action' as const,
      title: index ? 'Budget' : 'Chat with Kevin', location: '', startMs: start, endMs: start + 1_200_000, allDay: false, status: 'tentative' as const }));
    const when = 'Mon, Dec 21, 2026, 3:30 PM to 3:50 PM';
    const kevin = `${when} | past | not answered yet | Title: Chat with Kevin`;
    harness.agent = turn => turn.call === 1 ? call('list_events', {}) : call('answer', { facts: [
      { text: 'The chat with Kevin was on Dec 21, 2026, 3:30 PM to 3:50 PM.', sourceIds: ['T1'], quotes: [{ sourceId: 'T1', text: kevin }] },
      { text: 'Two meetings were on Dec 21, 2026 at 3:30 PM.', sourceIds: ['T1'], quotes: [{ sourceId: 'T1', text: when }] },
    ] });
    const { answer } = await harness.ask('What meetings did I have on December 21, 2026?');
    expect(answer.sourceStatus).toBe('verified');
    expect(answer.sources.map(source => source.emailId)).toEqual(['i1']);
    // The link shows the line it rests on, not the email's own preview.
    expect(answer.sources[0]!.excerpt).toContain('3:30 PM to 3:50 PM');
    expect(answer.text).toMatch(/3:50 PM\. \[S\d\]/);
    expect(answer.text).toMatch(/Two meetings .* 3:30 PM\.$/);
  });

  // Breaks: a meeting that is on is called cancelled, or one that is over or cancelled is
  // given as the next one, as a checked fact: the quote was real, only the sentence was not.
  it('refuses a fact that says the opposite of the calendar line it quotes', async () => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: misdatingPlanner });
    const event = (title: string, startMs: number, status: 'confirmed' | 'cancelled') => ({ accountId: 'primary', emailId: 'none', organizer: 'k@a.example', response: 'accepted' as const,
      title, location: '', startMs, endMs: startMs + 1_200_000, allDay: false, status });
    harness.deps.calendarEvents = () => [event('Old review', NOW - 86_400_000, 'confirmed'), event('Budget', NOW + 3_600_000, 'cancelled'), event('Quarterly review', NOW + 86_400_000, 'confirmed')];
    const lines: string[] = [];
    const line = (title: string) => lines.find(value => value.includes(title))!;
    const about = (text: string, title: string) => ({ text, sourceIds: ['T1'], quotes: [{ sourceId: 'T1', text: line(title) }] });
    const wrong = () => [about('The Quarterly review was cancelled.', 'Quarterly review'), about('Your next meeting is Old review.', 'Old review'), about('Budget is upcoming.', 'Budget')];
    const right = () => [about('The Quarterly review was not cancelled.', 'Quarterly review'), about('Your next meeting is Quarterly review.', 'Quarterly review'), about('Budget was cancelled.', 'Budget')];
    const feedback: string[] = [];
    harness.agent = turn => {
      if (turn.call === 1) return call('list_events', {});
      if (!lines.length) lines.push(...lastToolResult(turn).split('\n').filter(value => value.includes(' | Title: ')));
      else feedback.push(lastToolResult(turn));
      return call('answer', { facts: turn.call === 2 ? [...wrong(), ...right()] : [...right(), wrong()[0]] });
    };
    const { answer } = await harness.ask('Which meetings do I have?');
    expect(feedback[0]!.match(/fact \d: event status/g)).toEqual(['fact 1: event status', 'fact 2: event status', 'fact 3: event status']);
    expect(answer.text).toBe('The Quarterly review was not cancelled.\n\nYour next meeting is Quarterly review.\n\nBudget was cancelled.');
    expect(answer.warnings).toContain(OMITTED_WARNING);
  });

  // Breaks: a complete search that found nothing is hedged as incomplete, so the
  // warning stops meaning anything.
  it('says plainly that nothing was found when the search saw all the mail', async () => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: misdatingPlanner });
    backfilled(true);
    harness.agent = turn => turn.call === 1 ? call('deep_search', { question: QUESTION }) : call('answer', { facts: [] });
    const exchange = await harness.ask(QUESTION);
    expect(exchange.answer.text).toMatch(/^I could not find supporting mail in the selected accounts\./);
    expect(exchange.answer.warnings).not.toContain(INCOMPLETE_SEARCH_WARNING);
  });

  // Breaks: the agent's instructions stop telling it which date after/before
  // filter, or that an incomplete search is not proof of absence.
  it('tells the agent what after/before filter and how to report an incomplete search', async () => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: misdatingPlanner });
    harness.agent = () => call('answer', { facts: [] });
    await harness.ask(QUESTION);
    const system = harness.agentTurns[0]!.messages[0]!.content ?? '';
    expect(system).toContain('after/before filter the date an email was sent or received, never the date of an event it describes');
    expect(system).toContain('Never state as fact that an email does not exist.');
    // "The last email from…" goes by date, never by which email matched best.
    expect(system).toContain('Never pick it from deep_search');
    expect(system).toContain('add no remark about which mail was searched, downloaded or synchronizing');
  });
});

describe('the agent rephrases the question for deep search', () => {
  const NOW = Date.parse('2026-12-22T10:00:00+05:30');
  let harness: AssistantHarness | undefined;
  afterEach(async () => { await harness?.close(); harness = undefined; });

  // Breaks: the 2026-12-22 dev re-test. The agent hands deep_search its own
  // wording of the user's question, and that wording decided the search: an
  // "invite" made a Google Calendar reminder (no calendar data) fail the
  // invitation check, "received" made the meeting's date a mail-date filter
  // (read in UTC, with no range shown), and an extra word such as "including"
  // became a word every email had to contain. Each found nothing.
  it.each([
    'Find the meeting invite from Anthropic for December 21, 2026 and its time',
    'When was the meeting with Anthropic that I received a reminder for, on 2026-12-21?',
    'What time did the Anthropic meeting start on December 21, 2026, including the agenda?',
    'Anthropic meeting time on 21 December 2026 (calendar invitation or reminder)',
  ])('still finds the reminder when deep_search is asked: %s', async rephrased => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: (_prompt, purpose) => purpose === 'plan'
      ? JSON.stringify({ queries: ['Anthropic meeting'], entityTerms: ['Anthropic'], intent: 'all', quoteIntent: false, filters: { after: '2026-12-21', before: '2026-12-22' } })
      : NO_FACTS });
    await harness.mail('primary', 't-reminder', { id: 'reminder', fromAddress: REMINDER.fromAddress, fromName: 'Google Calendar',
      subject: REMINDER.subject, cleanBody: REMINDER.cleanBody, rawBody: REMINDER.rawBody, date: REMINDER.date });
    let shown = '';
    harness.agent = turn => {
      if (turn.call === 1) return { tools: [{ name: 'deep_search', arguments: { question: rephrased } }] };
      shown = lastToolResult(turn);
      return { tools: [{ name: 'answer', arguments: { facts: [] } }] };
    };
    const exchange = await harness.ask(QUESTION);
    expect(shown).toContain('Reminder: Meeting with Anthropic');
    expect(exchange.diagnostics?.plan).toMatchObject({ dateSubject: 'event', timeWindow: true });
  });
});

describe('a booking email that writes the meeting the way calendars do', () => {
  const NOW = Date.parse('2026-12-22T10:00:00+05:30');
  let harness: AssistantHarness | undefined;
  afterEach(async () => { await harness?.close(); harness = undefined; });
  const BOOKING = 'Your booking is confirmed. Meeting with Anthropic. Monday Dec 21 \u22c5 3:30 \u2013 3:50pm (India Standard Time - Kolkata)';
  const answerFrom = (factText: string, quoted = 'Monday Dec 21 \u22c5 3:30 \u2013 3:50pm (India Standard Time - Kolkata)') => (turn: Parameters<NonNullable<AssistantHarness['agent']>>[0]) => {
    if (turn.call === 1) return { tools: [{ name: 'deep_search', arguments: { question: QUESTION } }] };
    const id = /Source: (S\d+)/.exec(lastToolResult(turn))?.[1] ?? 'S1';
    return { tools: [{ name: 'answer', arguments: { facts: [{ text: factText, sourceIds: [id],
      quotes: [{ sourceId: id, text: quoted }] }] } }] };
  };
  const setUp = async () => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: (_prompt, purpose) => purpose === 'plan'
      ? JSON.stringify({ queries: ['Anthropic meeting'], entityTerms: ['Anthropic'], intent: 'all', quoteIntent: false, filters: {} })
      : NO_FACTS });
    await harness.mail('primary', 't-booking', { id: 'booking', fromAddress: 'bookings@scheduler.example', fromName: 'Scheduler',
      subject: 'Booking confirmed: Meeting with Anthropic', cleanBody: BOOKING, rawBody: `<p>${BOOKING}</p>`, date: at('2026-12-17T11:00:00+05:30') });
  };

  // Breaks: the 2026-12-22 dev re-test. The booking email (sent 2026-12-17)
  // showed "Monday Dec 21 ⋅ 3:30 – 3:50pm", the agent cited it, and the answer
  // was refused twice as an unsupported number: the year the user asked about
  // is not in the quote, and "3:30" there shares the "pm" of "3:50pm".
  it('answers from it with the year and the afternoon time the email means', async () => {
    await setUp();
    harness!.agent = answerFrom('The meeting with Anthropic was on Monday, December 21, 2026, from 3:30 PM to 3:50 PM India Standard Time.');
    const exchange = await harness!.ask(QUESTION);
    expect(exchange.answer.sourceStatus).toBe('verified');
    expect(exchange.answer.text).toContain('3:30 PM to 3:50 PM');
    expect(exchange.diagnostics?.answer?.first?.rejected).toEqual({});
  });

  // Breaks: the 2026-12-22 "last meeting with Anthropic" re-test. The agent
  // copied the line with "·" and "-" for "⋅" and "–"; the quote was refused as
  // not exact, twice, and the answer gave no time although the email was cited.
  it('answers from it when the quote writes the calendar\'s marks plainly', async () => {
    await setUp();
    harness!.agent = answerFrom('The meeting with Anthropic was on Monday, December 21, 2026, from 3:30 PM to 3:50 PM India Standard Time.',
      'Monday Dec 21 \u00b7 3:30 - 3:50pm (India Standard Time - Kolkata)');
    const exchange = await harness!.ask(QUESTION);
    expect(exchange.answer.sourceStatus).toBe('verified');
    expect(exchange.answer.text).toContain('3:30 PM to 3:50 PM');
    expect(exchange.diagnostics?.answer?.first?.rejected).toEqual({});
  });

  // Breaks: the fix lets the model change the time or the year, as long as it cites the booking.
  it.each([
    ['a morning time', 'The meeting with Anthropic was on December 21, 2026, from 3:30 AM to 3:50 PM.', 'clock'],
    ['another year', 'The meeting with Anthropic was on December 21, 2027, from 3:30 PM to 3:50 PM.', 'year'],
  ])('still refuses %s, and says which check refused', async (_case, factText, check) => {
    await setUp();
    harness!.agent = answerFrom(factText);
    const exchange = await harness!.ask(QUESTION);
    expect(exchange.answer.sourceStatus).not.toBe('verified');
    expect(exchange.diagnostics?.answer?.first?.rejected).toEqual({ unsupported_number_or_currency: 1 });
    expect(exchange.diagnostics?.answer?.first?.numberChecks).toEqual({ [check]: 1 });
    // The run's log line names the check, and nothing from the mail or the answer.
    const line = inboxAssistantRunSummary('r', 'completed', exchange.diagnostics!);
    expect(line).toContain(` number_checks=${check}:1`);
    for (const text of ['Anthropic', '3:30', '2027', 'December']) expect(line).not.toContain(text);
  });
});

describe('meeting mail that never says "meeting", among a lot of other mail', () => {
  const NOW = Date.parse('2026-12-22T10:00:00+05:30');
  let harness: AssistantHarness | undefined;
  afterEach(async () => { await harness?.close(); harness = undefined; });
  const CHAT = { subject: 'Chat with Kevin | Anthropic is about to start', body: 'Chat with Kevin | Anthropic starts at 2:00 AM PT. Join with Google Meet: meet.google.com/abc-defg-hij' };
  const start = async () => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: (_prompt, purpose) => purpose === 'plan'
      ? JSON.stringify({ queries: ['Anthropic meeting'], entityTerms: ['Anthropic'], intent: 'all', quoteIntent: false, filters: { after: '2026-12-21', before: '2026-12-22' } })
      : NO_FACTS });
  };
  const deepSearchOnly = (question = QUESTION) => {
    let shown = '';
    harness!.agent = turn => {
      if (turn.call === 1) return { tools: [{ name: 'deep_search', arguments: { question } }] };
      shown = lastToolResult(turn);
      return { tools: [{ name: 'answer', arguments: { facts: [] } }] };
    };
    return () => shown;
  };
  /** Anthropic mail that is not about a meeting, newest first: product news, receipts. */
  const otherAnthropicMail = async (count: number) => {
    for (let index = 0; index < count; index++) {
      const subject = `Anthropic product update ${index + 1}`;
      await harness!.mail('primary', `t-news-${index}`, { id: `news-${index}`, fromAddress: 'news@anthropic.example', fromName: 'Anthropic',
        subject, cleanBody: `${subject}: new features for teams.`, rawBody: `<p>${subject}: new features for teams.</p>`,
        date: at('2026-12-22T09:00:00+05:30') - index * 3_600 });
    }
  };

  // Breaks: the 2026-12-22 live retest. The Dec 21 reminder "Chat with Kevin
  // | Anthropic … is about to start" has no meeting word and no calendar data,
  // so every search turned it away and deep search reported 0 matches, even
  // after widening to every date.
  it('finds the chat reminder for the question', async () => {
    await start();
    await harness!.mail('primary', 't-chat', { id: 'chat', fromAddress: 'calendar-notification@google.com', fromName: 'Google Calendar',
      subject: CHAT.subject, cleanBody: CHAT.body, rawBody: `<p>${CHAT.body}</p>`, date: at('2026-12-21T15:20:00+05:30') });
    const shown = deepSearchOnly();
    const exchange = await harness!.ask(QUESTION);
    expect(shown()).toContain('Chat with Kevin | Anthropic is about to start');
    expect(exchange.diagnostics?.searchBroadened ?? []).not.toContain('meeting_words');
  });

  // Breaks: 176 Anthropic emails fill the "Anthropic" search's row limit with
  // newer mail, and the reminder is not found by any other search.
  it('finds it when newer mail about the same company fills a search\'s rows', async () => {
    await start();
    await otherAnthropicMail(70);
    await harness!.mail('primary', 't-chat', { id: 'chat', fromAddress: 'calendar-notification@google.com', fromName: 'Google Calendar',
      subject: CHAT.subject, cleanBody: CHAT.body, rawBody: `<p>${CHAT.body}</p>`, date: at('2026-12-21T15:20:00+05:30') });
    const shown = deepSearchOnly();
    const exchange = await harness!.ask(QUESTION);
    expect(shown()).toContain('Chat with Kevin | Anthropic is about to start');
    // The row limit was genuinely reached, so the coverage says so; it is not hidden.
    expect(exchange.diagnostics?.accounts?.some(account => account.truncated)).toBe(true);
  });

  // Breaks: mail that names the company but reads as no meeting is reported
  // as "nothing found", or is shown as if it answered the question.
  it('shows company mail that reads as no meeting only as labelled closest matches', async () => {
    await start();
    await otherAnthropicMail(3);
    const shown = deepSearchOnly();
    const exchange = await harness!.ask(QUESTION);
    expect(shown()).toContain('Anthropic product update');
    expect(shown()).toContain('reads as a meeting, call or invitation');
    expect(exchange.diagnostics?.searchBroadened).toContain('meeting_words');
  });

  // Breaks: a run that turns every returned email away looks the same in
  // app.log as one whose searches returned nothing. The line counts them by
  // check, and quotes nothing.
  it('logs how many rows came back and which check turned them away', async () => {
    await start();
    await otherAnthropicMail(3);
    deepSearchOnly();
    const exchange = await harness!.ask(QUESTION);
    const strict = exchange.diagnostics!;
    const line = inboxAssistantRunSummary('r', 'completed', strict);
    expect(line).toMatch(/ rows=[1-9]\d* /);
    expect(line).toMatch(/ turned_away=\S+ /);
    for (const text of ['Anthropic', 'product update', 'Kevin']) expect(line).not.toContain(text);
  });

  // Breaks: words the agent adds to its rewording ("Kevin", "Kolkata") become
  // words every email must contain, so what deep search finds changes run to run.
  it('requires only the words of the user\'s own question', async () => {
    await start();
    await harness!.mail('primary', 't-chat', { id: 'chat', fromAddress: 'calendar-notification@google.com', fromName: 'Google Calendar',
      subject: 'Meeting with Anthropic', cleanBody: 'Meeting with Anthropic on Monday Dec 21 at 3:30pm.', rawBody: '<p>Meeting with Anthropic on Monday Dec 21 at 3:30pm.</p>',
      date: at('2026-12-17T11:00:00+05:30') });
    const shown = deepSearchOnly('Anthropic meeting with Kevin in Kolkata on December 21, 2026: start time and details');
    await harness!.ask(QUESTION);
    expect(shown()).toContain('Meeting with Anthropic');
  });
});

describe('the meeting among notices and newer mail about the same company', () => {
  const NOW = Date.parse('2026-12-22T10:00:00+05:30');
  let harness: AssistantHarness | undefined;
  afterEach(async () => { await harness?.close(); harness = undefined; });
  const REMINDER_CHAT = { subject: 'Chat with Kevin | Anthropic is about to start', body: 'Chat with Kevin | Anthropic starts at 2:00 AM PT.' };
  const start = async () => {
    harness = await createAssistantHarness({ now: () => NOW, timeZone: 'Asia/Kolkata', ai: (_prompt, purpose) => purpose === 'plan'
      ? JSON.stringify({ queries: ['Anthropic meeting'], entityTerms: ['Anthropic'], intent: 'all', quoteIntent: false, filters: {} })
      : NO_FACTS });
    await harness.mail('primary', 't-chat', { id: 'chat', fromAddress: 'calendar-notification@google.com', fromName: 'Google Calendar',
      subject: REMINDER_CHAT.subject, cleanBody: REMINDER_CHAT.body, rawBody: `<p>${REMINDER_CHAT.body}</p>`, date: at('2026-12-21T15:20:00+05:30') });
  };
  const add = async (prefix: string, count: number, subject: (n: number) => string, body: string, firstAt: string, spacingSeconds = 1_800) => {
    for (let index = 0; index < count; index++) {
      await harness!.mail('primary', `t-${prefix}-${index}`, { id: `${prefix}-${index}`, fromAddress: `${prefix}@notices.example`,
        subject: subject(index + 1), cleanBody: body, rawBody: `<p>${body}</p>`, date: at(firstAt) - index * spacingSeconds });
    }
  };
  const run = async () => {
    let shown = '';
    harness!.agent = turn => {
      if (turn.call === 1) return { tools: [{ name: 'deep_search', arguments: { question: QUESTION } }] };
      shown = lastToolResult(turn);
      return { tools: [{ name: 'answer', arguments: { facts: [] } }] };
    };
    const exchange = await harness!.ask(QUESTION);
    return { shown, exchange };
  };

  // Breaks: the 2026-12-22 live retest. Card notices for payments to the
  // company passed as meeting mail on "call us at" and "session" in their
  // small print, 53 emails matched, and the reminder was not among the 24 reviewed.
  it('turns away payment notices and reviews the reminder', async () => {
    await start();
    await add('notice', 40, n => `Transaction alert: INR ${n},999 spent at ANTHROPIC`,
      'If you did not make this transaction, call us at 1800 000 000. Your online banking session has ended.', '2026-12-22T09:30:00+05:30');
    const { shown, exchange } = await run();
    expect(shown).toContain('Chat with Kevin | Anthropic is about to start');
    expect(shown).not.toContain('Transaction alert');
    expect(exchange.diagnostics?.accounts?.[0]?.turnedAway?.meeting_words).toBeGreaterThanOrEqual(40);
  });

  // Breaks: newer meeting-like mail about the company (webinar announcements
  // after the event) fills the review limit before the reminder sent on the
  // event's day.
  it('ranks the mail sent around the event above newer meeting mail', async () => {
    await start();
    // All sent after the event (2026-12-22 04:40 to 09:30 IST), more than the 24 the review takes.
    await add('webinar', 30, n => `Anthropic webinar ${n}: building agents`, 'Register for the Anthropic webinar.', '2026-12-22T09:30:00+05:30', 600);
    const { shown } = await run();
    const blocks = shown.split('\n\n---\n\n');
    const position = blocks.findIndex(block => block.includes('Chat with Kevin | Anthropic is about to start'));
    // Block 0 is the "Found N excerpts" header: the reminder is the first source.
    expect(position).toBe(1);
  });

  // Breaks: the agent converts "2:00 AM PT" to IST itself; the converted time
  // is not in the quote, so the fact is refused, and no rule told it not to.
  it('tells the agent to give a time as the source writes it, never converted', async () => {
    await start();
    let system = '';
    harness!.agent = turn => {
      system = turn.messages[0]!.content as string;
      return { tools: [{ name: 'answer', arguments: { facts: [] } }] };
    };
    await harness!.ask(QUESTION);
    expect(system).toContain('Never convert a time to another time zone yourself');
  });

  // Breaks: the 2026-12-22 "last meeting with Anthropic" re-test. The answer was
  // refused and "Related emails" listed the last six read, which after a deep
  // search are its worst matches: newsletters, without the booking or reminder.
  it('offers the best matches, and first what a refused statement cited, as related mail', async () => {
    await start();
    for (let index = 0; index < 9; index++) {
      const body = `Anthropic webinar ${index + 1}: join the session online.`;
      await harness!.mail('primary', `t-web-${index}`, { id: `web-${index}`, fromAddress: 'events@news.example', fromName: 'Events',
        subject: `Webinar ${index + 1} with Anthropic`, cleanBody: body, rawBody: `<p>${body}</p>`, date: at('2026-11-20T09:00:00+05:30') - index * 86_400 });
    }
    let order: string[] = [];
    const refuse = (cite: () => string[]) => (turn: Parameters<NonNullable<AssistantHarness['agent']>>[0]) => {
      // By the conversation, not turn.call: that counts on across both questions.
      if (!turn.messages.some(message => message.role === 'tool')) return { tools: [{ name: 'deep_search', arguments: { question: QUESTION } }] };
      if (lastToolResult(turn).includes('Source: S1')) order = [...lastToolResult(turn).matchAll(/^Source: (S\d+)/gm)].map(match => match[1]!);
      return { tools: [{ name: 'answer', arguments: { facts: cite().map(id => ({ text: 'The meeting was in the afternoon.', sourceIds: [id], quotes: [{ sourceId: id, text: 'words in no email' }] })) } }] };
    };
    harness!.agent = refuse(() => []);
    const plain = await harness!.ask(QUESTION);
    expect(order.length).toBeGreaterThan(6);
    expect(plain.answer.sourceStatus).toBe('related');
    expect(plain.answer.sources[0]!.subject).toBe(REMINDER_CHAT.subject);
    expect(plain.answer.sources.map(source => source.id)).toEqual(order.slice(0, 6));
    harness!.agent = refuse(() => [order.at(-1)!]);
    const cited = await harness!.ask(QUESTION);
    expect(cited.answer.sources.map(source => source.id)).toEqual([order.at(-1), ...order.slice(0, 5)]);
    // An email the agent chose to open comes before what a search returned.
    const steps = [{ name: 'deep_search', arguments: { question: QUESTION } }, { name: 'read_message', arguments: { id: order.at(-1)! } }];
    harness!.agent = () => ({ tools: [steps.shift() ?? { name: 'answer', arguments: { facts: [] } }] });
    const opened = await harness!.ask(QUESTION);
    expect(opened.answer.sources.map(source => source.id)).toEqual([order.at(-1), ...order.slice(0, 5)]);
  });

  // Breaks: "last meeting" is answered from the newest email (a booking sent
  // Dec 3 for Dec 7) instead of the latest event, when an older email booked a
  // later one; nothing told the agent which date "last" is about.
  it('tells the agent to order meetings by the event\'s date, not the email\'s', async () => {
    await start();
    let system = '';
    harness!.agent = turn => {
      system = turn.messages[0]!.content as string;
      return { tools: [{ name: 'answer', arguments: { facts: [] } }] };
    };
    await harness!.ask('tell time of last meeting with anthropic');
    expect(system).toContain('compare the dates the emails give for the events themselves, not the dates the emails were sent');
  });
});
