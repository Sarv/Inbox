import { describe, expect, it } from 'vitest';

import { INBOX_ASSISTANT_FOLLOWUP_SEPARATOR } from '../../../../electron/services/inbox-assistant-context';
import { inboxAssistantMeetingEvidence,
  EVENT_MAIL_FOLLOWUP_DAYS, EVENT_MAIL_LOOKBACK_DAYS, explicitInboxAssistantDates, inboxAssistantEventDateMatcher,
  inboxAssistantTermWords, matchesAllInboxAssistantWords, matchesInboxAssistantTerm, meaningfulInboxAssistantTerms, resolveInboxAssistantSearchScope,
} from '../../../../electron/services/inbox-assistant-search-scope';

describe('Inbox Agent host-derived search constraints', () => {
  it('interprets today in the selected local timezone even when UTC is the previous date', () => {
    const scope = resolveInboxAssistantSearchScope('is any meetings invite today', { nowMs: Date.parse('2026-10-22T19:00:00Z'), timeZone: 'Asia/Kolkata' });
    expect(scope.filters).toEqual({ after: '2026-10-23', before: '2026-10-24' });
    expect(scope.timeWindow).toMatchObject({ dateFrom: Date.parse('2026-10-22T18:30:00Z') / 1000, dateTo: Date.parse('2026-10-23T18:30:00Z') / 1000 - 1, timeZone: 'Asia/Kolkata' });
    expect(scope.timeWindow?.label).toContain('message dates');
    expect(scope.topicTerms).toEqual(['meeting']);
    expect(scope.queryTerms).not.toEqual(expect.arrayContaining(['any', 'today']));
    expect(scope.meetingIntent).toBe(true);
    expect(scope.invitationIntent).toBe(true);
  });

  it.each([
    ['2026-03-08T15:00:00Z', '2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z', 23],
    ['2026-11-01T15:00:00Z', '2026-11-01T04:00:00Z', '2026-11-02T05:00:00Z', 25],
  ])('uses real local-day boundaries across DST at %s', (now, start, end, hours) => {
    const window = resolveInboxAssistantSearchScope('meeting invitations today', { nowMs: Date.parse(now), timeZone: 'America/New_York' }).timeWindow!;
    expect(window.dateFrom).toBe(Date.parse(start) / 1000);
    expect(window.dateTo).toBe(Date.parse(end) / 1000 - 1);
    expect(window.dateTo + 1 - window.dateFrom).toBe(hours * 3600);
  });

  it('keeps a named company and the meeting family as independently required groups', () => {
    const scope = resolveInboxAssistantSearchScope('any TCS meeting invitations today?', { today: '2026-10-23', timeZone: 'UTC' });
    const matches = (value: string) => scope.topicGroups.every(group => group.some(term => matchesInboxAssistantTerm(value, term)));
    expect(matches('TCS Meeting Confirmation')).toBe(true);
    expect(matches('TCS invitation')).toBe(true);
    expect(matches('TCS pricing escalation')).toBe(false);
    expect(matches('Other company Meeting Confirmation')).toBe(false);
    expect(matchesInboxAssistantTerm('PostCSS', 'TCS')).toBe(false);
    expect(matchesInboxAssistantTerm('EPFO3.0', 'EPFO')).toBe(true);
  });

  it.each([
    'Are there any meeting invites in my inbox today?',
    'What meeting invites arrived today?',
    'Create a summary of meeting invitations received today',
    'Create a list of meetings mentioned in email',
  ])('does not require research/mailbox grammar to appear in invitation content: %s', question => {
    const scope = resolveInboxAssistantSearchScope(question, { today: '2026-10-23', timeZone: 'UTC' });
    expect(scope.topicTerms).toEqual(['meeting']);
    expect(scope.topicGroups).toHaveLength(1);
    expect(scope.topicGroups.every(group => group.some(term => matchesInboxAssistantTerm('Meeting Confirmation | Sarv <> Vembu', term)))).toBe(true);
  });

  it('retains real company and sender anchors while ignoring arrival and mailbox grammar', () => {
    const scope = resolveInboxAssistantSearchScope('What TCS meeting invitations arrived from Prakash in my inbox today?', { today: '2026-10-23', timeZone: 'UTC' });
    expect(scope.topicTerms).toEqual(['TCS', 'Prakash', 'meeting']);
    expect(scope.topicGroups.slice(0, 2)).toEqual([['TCS'], ['Prakash']]);
    expect(scope.queryTerms).toEqual(expect.arrayContaining(['TCS', 'Prakash']));
    expect(scope.queryTerms).not.toEqual(expect.arrayContaining(['arrived', 'inbox']));
  });

  it('never interprets functional words as topics, or negated/ambiguous dates as today only', () => {
    expect(meaningfulInboxAssistantTerms(['any', 'today', 'show me', 'TCS', 'Meeting Confirmation'])).toEqual(['TCS', 'Meeting Confirmation']);
    expect(resolveInboxAssistantSearchScope('meetings not today', { timeZone: 'UTC' }).timeWindow).toBeUndefined();
    expect(resolveInboxAssistantSearchScope('meetings today or tomorrow', { timeZone: 'UTC' }).timeWindow).toBeUndefined();
    expect(resolveInboxAssistantSearchScope('meetings since yesterday', { timeZone: 'UTC' }).timeWindow).toBeUndefined();
    expect(resolveInboxAssistantSearchScope('meetings last week and today', { timeZone: 'UTC' }).timeWindow).toBeUndefined();
    expect(resolveInboxAssistantSearchScope('do I have new meeting invitations today', { timeZone: 'UTC' }).topicTerms).toEqual(['meeting']);
    expect(resolveInboxAssistantSearchScope('meetings today', { timeZone: 'UTC' }).invitationIntent).toBeUndefined();
  });

  it('resolves last week as a local Monday range and does not inherit an old relative date', () => {
    const scope = resolveInboxAssistantSearchScope(`meeting invitations last week${INBOX_ASSISTANT_FOLLOWUP_SEPARATOR}TCS quote today`, { today: '2026-10-23', timeZone: 'Asia/Kolkata' });
    expect(scope.filters).toEqual({ after: '2026-10-12', before: '2026-10-19' });
    expect(scope.topicTerms).toEqual(['meeting']);
  });
});

describe('matching a topic against mail text', () => {
  // Breaks: a phrase split by the line wrap of a stored plain-text body
  // ("Mahindra\nLogistics") is not found, so the email is discarded.
  it('matches a phrase across any whitespace, still as whole words and in order', () => {
    expect(matchesInboxAssistantTerm('because Mahindra\nLogistics normally pays', 'Mahindra Logistics')).toBe(true);
    expect(matchesInboxAssistantTerm('Mahindra \u00a0  Logistics', 'Mahindra Logistics')).toBe(true);
    expect(matchesInboxAssistantTerm('Logistics by Mahindra', 'Mahindra Logistics')).toBe(false);
    expect(matchesInboxAssistantTerm('Mahindras Logistics', 'Mahindra Logistics')).toBe(false);
    expect(matchesInboxAssistantTerm('cost (INR) total', 'cost (INR)')).toBe(true);
  });

  // Breaks: "the", "did" or a date word is required in the mail, or a term made
  // only of such words matches every email.
  it('reduces a term to its meaningful words', () => {
    expect(inboxAssistantTermWords('the SCADA upgrade')).toEqual(['SCADA', 'upgrade']);
    expect(inboxAssistantTermWords("Karnataka's GCC policy")).toEqual(['Karnataka', 'GCC', 'policy']);
    expect(inboxAssistantTermWords('Did HDFC Bank')).toEqual(['HDFC', 'Bank']);
    expect(inboxAssistantTermWords('the of tomorrow')).toEqual([]);
  });

  // Breaks: mail that words a topic differently from the question ("Office lease
  // renewal - Baner" for "Baner office lease") is thrown away although the
  // search index, which matches words in any order, found it.
  it('matches when every meaningful word is present, in any order, and nothing when one is missing', () => {
    expect(matchesAllInboxAssistantWords('Office lease renewal - Baner', 'Baner office lease')).toBe(true);
    expect(matchesAllInboxAssistantWords("Karnataka's new GCC policy offers", "Karnataka's GCC policy")).toBe(true);
    expect(matchesAllInboxAssistantWords('Commercial proposal - BHEL Haridwar SCADA network upgrade', 'the SCADA upgrade')).toBe(true);
    expect(matchesAllInboxAssistantWords('SCADA maintenance contract', 'the SCADA upgrade')).toBe(false);
    expect(matchesAllInboxAssistantWords('upgraded SCADA', 'SCADA upgrade')).toBe(false);
    expect(matchesAllInboxAssistantWords('anything at all', 'the of tomorrow')).toBe(false);
  });
});

describe('an event date is not a mail date', () => {
  const KOLKATA = { nowMs: Date.parse('2026-12-22T10:00:00+05:30'), timeZone: 'Asia/Kolkata' };
  const startOf = (date: string, offset: string) => Date.parse(`${date}T00:00:00${offset}`) / 1000;

  // Breaks: "the meeting with Anthropic yesterday" filters mail to yesterday's
  // date, so the reminder that arrived the day before (2026-12-22 repro) is
  // never searched and the agent says no such mail exists.
  it('reads the reported question as a question about the meeting, searching the weeks around it', () => {
    const scope = resolveInboxAssistantSearchScope('What time was the meeting with Anthropic yesterday, December 21, 2026?', KOLKATA);
    expect(scope.dateSubject).toBe('event');
    expect(scope.filters).toEqual({});
    expect(scope.eventWindow).toMatchObject({ after: '2026-12-21', before: '2026-12-22', timeZone: 'Asia/Kolkata' });
    expect(scope.eventWindow!.label).toContain('event dates');
    expect(scope.timeWindow).toMatchObject({
      dateFrom: startOf(addDays('2026-12-21', -EVENT_MAIL_LOOKBACK_DAYS), '+05:30'),
      dateTo: startOf(addDays('2026-12-22', EVENT_MAIL_FOLLOWUP_DAYS), '+05:30') - 1,
    });
    // The reminder, sent 2026-12-20 15:30 IST, is inside what is searched.
    expect(Date.parse('2026-12-20T15:30:00+05:30') / 1000).toBeGreaterThanOrEqual(scope.timeWindow!.dateFrom);
    expect(scope.timeWindow!.label).toContain('around an event on 2026-12-21');
    expect(scope.topicGroups[0]).toEqual(['Anthropic']);
    expect(scope.queryTerms[0]).toBe('Anthropic');
    expect(scope.queryTerms).toContain('Anthropic meeting');
  });

  // Breaks: a question about MAIL ("received", "sent", an invitation) loses its
  // date filter and lists mail from every week around it.
  it.each([
    'Which meeting invites did I receive yesterday?',
    'What did Anthropic send yesterday about the meeting?',
    'meeting emails that arrived yesterday',
    'is any meetings invite yesterday',
  ])('keeps a mail date as a mail-date filter: %s', question => {
    const scope = resolveInboxAssistantSearchScope(question, KOLKATA);
    expect(scope.dateSubject).toBe('message');
    expect(scope.eventWindow).toBeUndefined();
    expect(scope.filters).toEqual({ after: '2026-12-21', before: '2026-12-22' });
    expect(scope.timeWindow).toMatchObject({ dateFrom: startOf('2026-12-21', '+05:30'), dateTo: startOf('2026-12-22', '+05:30') - 1 });
  });

  // Breaks: a date written out ("on 21 December") is ignored for an event, or a
  // question whose two dates disagree is silently narrowed to one of them.
  it('reads written-out event dates and refuses to guess between two that disagree', () => {
    for (const question of ['When is the call with Anthropic on December 21, 2026?', 'the Anthropic demo on 21st Dec', 'Anthropic meeting on 2026-12-21']) {
      expect(resolveInboxAssistantSearchScope(question, KOLKATA).eventWindow, question).toMatchObject({ after: '2026-12-21', before: '2026-12-22' });
    }
    const conflicting = resolveInboxAssistantSearchScope('the meeting with Anthropic yesterday, December 20', KOLKATA);
    expect(conflicting.dateSubject).toBe('event');
    expect(conflicting.eventWindow).toBeUndefined();
    expect(conflicting.timeWindow).toBeUndefined();
    expect(explicitInboxAssistantDates('from Sept 3rd to 4 March 2027, not 2026-02-30 or May 40', '2026-12-22')).toEqual(['2026-09-03', '2027-03-04']);
  });

  // Breaks: "yesterday" is resolved in UTC (or the machine's zone), so a user in
  // California and one in India asking at the same instant get the same day.
  it('resolves the event day in the user\'s own time zone', () => {
    const instant = Date.parse('2026-12-22T01:00:00Z');
    const la = resolveInboxAssistantSearchScope('the meeting with Anthropic yesterday', { nowMs: instant, timeZone: 'America/Los_Angeles' });
    const india = resolveInboxAssistantSearchScope('the meeting with Anthropic yesterday', { nowMs: instant, timeZone: 'Asia/Kolkata' });
    expect(la.eventWindow).toMatchObject({ after: '2026-12-20', before: '2026-12-21' });
    expect(india.eventWindow).toMatchObject({ after: '2026-12-21', before: '2026-12-22' });
    expect(la.timeWindow!.dateTo).toBe(startOf(addDays('2026-12-21', EVENT_MAIL_FOLLOWUP_DAYS), '-08:00') - 1);
  });

  // Breaks: mail that names the event's day is not ranked above mail that only
  // falls in the searched weeks, or a neighbouring day counts as a mention.
  it('recognises the event day as mail and calendar data write it', () => {
    const matches = inboxAssistantEventDateMatcher({ after: '2026-12-21', before: '2026-12-22', timeZone: 'Asia/Kolkata', label: '' })!;
    for (const text of ['Reminder: Meeting with Anthropic @ Mon Dec 21, 2026 3:30pm - 3:50pm (IST)', 'on 21st of December', 'Date: 2026-12-21', 'DTSTART;TZID=Asia/Kolkata:20261221T153000']) {
      expect(matches(text), text).toBe(true);
    }
    for (const text of ['Dec 2', 'Dec 211', 'December 22', '20261222T100000Z', '120261221']) expect(matches(text), text).toBe(false);
    expect(inboxAssistantEventDateMatcher({ after: '2026-12-01', before: '2027-01-01', timeZone: 'UTC', label: '' })).toBeUndefined();
    expect(inboxAssistantEventDateMatcher(undefined)).toBeUndefined();
    // A hostile body is cut before it is matched, so its length costs nothing.
    expect(matches(`${'9'.repeat(2_000_000)} Dec 21`)).toBe(false);
  });

  // Breaks: a bare "meeting" search fills its row limit with other meetings and
  // reports "the search limit was reached" for a question about one company.
  it('searches the named company, alone and with each meeting word, and the bare meeting words only with no company', () => {
    expect(resolveInboxAssistantSearchScope('meeting with Anthropic', KOLKATA).queryTerms)
      // Since 2026-12-22 also with call, chat and session: meeting mail that never says "meeting".
      .toEqual(['Anthropic', 'Anthropic meeting', 'Anthropic invitation', 'Anthropic invite', 'Anthropic appointment', 'Anthropic call', 'Anthropic chat', 'Anthropic session']);
    expect(resolveInboxAssistantSearchScope('any meetings yesterday?', KOLKATA).queryTerms).toEqual(['meeting', 'invitation', 'invite', 'appointment']);
  });
});

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

describe('the user\'s own words decide what an agent\'s rewording means', () => {
  const KOLKATA = { nowMs: Date.parse('2026-12-22T10:00:00+05:30'), timeZone: 'Asia/Kolkata' };
  const ASKED = 'What time was the meeting with Anthropic yesterday, December 21, 2026?';
  const resolve = (question: string, askedQuestion?: string) =>
    resolveInboxAssistantSearchScope(question, { ...KOLKATA, ...(askedQuestion === undefined ? {} : { askedQuestion }) });

  // Breaks: the 2026-12-22 dev re-test. deep_search is given the agent's
  // wording; its "invite" or "received" made the meeting's day a filter on
  // when mail arrived, and the day-before reminder was never searched.
  it.each([
    'Find the meeting invite from Anthropic for December 21, 2026 and its time',
    'When was the meeting with Anthropic that I received a reminder for, on 2026-12-21?',
  ])('keeps the meeting\'s date an event date when the agent writes: %s', rewording => {
    expect(resolve(rewording).dateSubject).not.toBe('event');
    const scope = resolve(rewording, ASKED);
    expect(scope.dateSubject).toBe('event');
    expect(scope.filters).toEqual({});
    expect(scope.eventWindow).toMatchObject({ after: '2026-12-21', before: '2026-12-22' });
    expect(scope.timeWindow!.label).toContain('message dates around an event on 2026-12-21');
  });

  // Breaks: the agent's added "invite" limits the search to calendar
  // invitations, so a Google Calendar reminder (no calendar data) is dropped.
  it('limits the search to invitations only when the user asked for one', () => {
    expect(resolve('Find the meeting invite from Anthropic for December 21, 2026', ASKED).invitationIntent).toBeUndefined();
    expect(resolve('Anthropic meeting on December 21', 'Show me the invitation for the Anthropic meeting').invitationIntent).toBe(true);
    expect(resolve('Find the meeting invite from Anthropic').invitationIntent).toBe(true);
  });

  // Breaks: a rewording without a date loses the day the user asked about.
  it('uses the user\'s date when the rewording names none, and the rewording\'s own when it does', () => {
    expect(resolve('Anthropic meeting time', ASKED).eventWindow).toMatchObject({ after: '2026-12-21', before: '2026-12-22' });
    expect(resolve('Anthropic meeting on December 14, 2026', ASKED).eventWindow).toMatchObject({ after: '2026-12-14', before: '2026-12-15' });
  });

  // Breaks: a question the user asked about MAIL dates ("invites I received
  // yesterday") is widened into an event search because the agent reworded it.
  it('keeps a mail-date question a mail-date question however the agent words it', () => {
    const scope = resolve('Meetings with Anthropic yesterday', 'Which meeting invites did I receive yesterday?');
    expect(scope.dateSubject).toBe('message');
    expect(scope.eventWindow).toBeUndefined();
    expect(scope.timeWindow!.label).toContain('2026-12-21 to 2026-12-22 (exclusive), Asia/Kolkata; message dates');
  });

  // Breaks: a user question that says nothing about whose date it is
  // overrides the agent's clear wording, in either direction.
  it('lets the rewording decide when the user\'s words leave it open', () => {
    expect(resolve('Meetings with Anthropic yesterday', 'Anything about Anthropic?').dateSubject).toBe('event');
    expect(resolve('Mail I received from Anthropic yesterday', 'Anything about Anthropic?').dateSubject).toBe('message');
  });

  // Breaks: words that name the KIND of mail ("reminder", "including the
  // agenda") become words every email must contain, so the mail is rejected.
  it('does not require the words that describe the mail rather than the meeting', () => {
    const groups = (question: string) => resolve(question, ASKED).topicGroups.map(group => group[0]);
    expect(groups('What time did the Anthropic meeting start on December 21, 2026, including the agenda?')).toEqual(['Anthropic', 'meeting']);
    expect(groups('Anthropic meeting time on 21 December 2026 (calendar invitation or reminder)')).toEqual(['Anthropic', 'meeting']);
    expect(groups('Find the meeting invite from Anthropic for December 21, 2026 and its time')).toEqual(['Anthropic', 'meeting']);
  });
});

describe('mail that reads as a meeting', () => {
  // Breaks: a meeting question turns away mail about a call, chat, session or
  // booking, or one that is "about to start", because it never says "meeting".
  it.each([
    ['Chat with Kevin | Anthropic is about to start', ''],
    ['Your call with Anthropic', ''],
    ['Booking confirmed: Anthropic onboarding session', ''],
    ['Reminder', 'Join with Google Meet: meet.google.com/abc-defg-hij'],
    ['Reminder', 'Your chat with Kevin from Anthropic starts in 10 minutes.'],
  ])('counts as meeting mail: %s / %s', (subject, body) => {
    expect(inboxAssistantMeetingEvidence(subject, `${subject}\n${body}`)).toBe(true);
  });

  // Breaks: a card or bank notice for a payment to the company passes as
  // meeting mail on its small print ("call us at", "your session", "events")
  // and crowds the reminder out of the review limit (2026-12-22 live retest).
  it.each([
    ['Transaction alert: INR 1,999 spent at ANTHROPIC', 'If you did not make this transaction, call us at 1800 000 000. Your online banking session has ended. View recent events in the app.'],
    ['Your Anthropic invoice', 'Questions? Chat with our support team or call 1800 000 000.'],
    ['Anthropic product update: new features', 'Read about our latest events and sessions.'],
    ['Recall of a recipe', 'Nothing here.'],
  ])('does not count: %s', (subject, body) => {
    expect(inboxAssistantMeetingEvidence(subject, `${subject}\n${body}`)).toBe(false);
  });

  // Breaks: the anchored searches miss mail about a meeting that is called a chat or call.
  it('searches for the subject with chat, call and session as well', () => {
    const scope = resolveInboxAssistantSearchScope('What time was the meeting with Anthropic yesterday?', { nowMs: Date.parse('2026-12-22T10:00:00+05:30'), timeZone: 'Asia/Kolkata' });
    expect(scope.queryTerms).toEqual(expect.arrayContaining(['Anthropic', 'Anthropic meeting', 'Anthropic chat', 'Anthropic call', 'Anthropic session']));
    expect(scope.queryTerms.length).toBeLessThanOrEqual(8);
    // Without a subject, a bare "chat" would find every chat: not searched.
    expect(resolveInboxAssistantSearchScope('What meetings do I have tomorrow?').queryTerms).not.toContain('chat');
  });

  // Breaks: the agent's own words become required anchors.
  it('keeps only anchors the user also wrote, or the rewording\'s when they share none', () => {
    const resolve = (question: string, askedQuestion: string) => resolveInboxAssistantSearchScope(question, { askedQuestion }).topicGroups.map(group => group[0]);
    expect(resolve('Anthropic meeting with Kevin in Kolkata', 'What time was the meeting with Anthropic yesterday?')).toEqual(['Anthropic', 'meeting']);
    expect(resolve('Meeting with Stripe about billing', 'What time was the meeting with Anthropic yesterday?')).toEqual(['Stripe', 'billing', 'meeting']);
  });

  // Breaks: the agent rewords "last meeting with anthropic" and one stray word or
  // full stop becomes required, so 454 emails were turned away and it answered
  // that no such meeting exists (seen live 2026-12-22).
  it.each([
    'What was the last meeting with Anthropic.',
    'Find emails about meetings with Anthropic/Kevin and the exact time of the latest one',
    'last meeting with Anthropic-related people',
    'latest completed meeting with anthropic.com',
    'the most recent meeting that took place with Anthropic, with exact time and participants',
  ])('requires only the company for %j', question => {
    const { topicGroups } = resolveInboxAssistantSearchScope(question, { askedQuestion: 'tell time of last meeting with anthropic' });
    expect(topicGroups.map(group => group[0]!.toLowerCase())).toEqual(['anthropic', 'meeting']);
  });

  // Breaks: a question typed with its full stop requires "Anthropic." with the dot.
  it('drops the punctuation that ends a sentence from a required word', () => {
    expect(resolveInboxAssistantSearchScope('When is the meeting with Anthropic.').topicGroups[0]).toEqual(['Anthropic']);
    expect(resolveInboxAssistantSearchScope('When is the meeting with sarv.com?').topicGroups[0]).toEqual(['sarv.com']);
  });
});
