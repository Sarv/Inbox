import { describe, expect, it } from 'vitest';

import type { InboxAssistantGroundedFact } from '../../../../electron/services/inbox-assistant-answer';
import { asksForChange, claimsUnmadeChange, contradictsEventStatus } from '../../../../electron/services/inbox-assistant-claims';

const NOTHING = { changed: false, undone: false };
const REQUEST = { ...NOTHING, requested: true };

describe('what the assistant says it changed', () => {
  // Breaks: the user reads that a change was made, does not look at the card, and nothing ever happens.
  it.each([
    'I archived them.', "I've just moved both emails to Trash.", 'I have successfully sent the reply.', 'I went ahead and labelled it Travel.', 'I\u2019ve gone ahead and archived both.',
    'Done, I added the label Travel to the email.', 'I added the "Travel" label.', 'I removed the label.', 'I created a new filter.', 'I set up a rule.', 'I put them in the Travel folder.',
    'I found the two emails from Neha and archived them.', 'I scheduled the meeting.', 'I have cancelled the call with Tom.', 'I set up a meeting.', 'I undid it.',
  ])('refuses its own claim, whatever the user asked: %s', text => {
    for (const done of [NOTHING, REQUEST]) expect(claimsUnmadeChange('message', text, done)).toBe(true);
    expect(claimsUnmadeChange('fact', text, NOTHING)).toBe(true);
  });

  // Breaks: "Your reply was sent." is shown after "Reply to Tom", although nothing was sent.
  it.each([
    'The two emails were archived.', 'Your reply was sent.', 'The email was labelled Travel.', 'The emails from Neha have now been marked as read.', 'They have all been archived.', 'It has been undone.',
    'The label was added.', 'The filter has been created.', 'The meeting with Tom was scheduled.', 'All set: the label is on the email.', 'Done.', 'Done: archived 12 emails.', 'Archived 2 emails.', '- Sent the reply to Tom.',
    'I looked at both. Nothing else was found, and the emails were archived.', 'Both emails are now deleted.', 'No problem, the email was deleted.',
  ])('refuses the report of a change the user asked for: %s', text => {
    expect(claimsUnmadeChange('message', text, REQUEST)).toBe(true);
  });

  // Breaks: a true sentence about the mail is replaced by "Nothing in your mail was changed or sent."
  it.each([
    'Sent mail to Priya: none in the last week.', 'The email has been moved to Trash, so it is not in your Inbox.', 'Your reply was sent.', 'The two emails were archived.', 'It has been undone.', 'Done: here is the list.',
  ])('shows what it says about mail when no change was asked for: %s', text => {
    expect(claimsUnmadeChange('message', text, NOTHING)).toBe(false);
  });
  it.each([
    'I cannot tell whether the reply has been sent.', 'No emails have been archived.', 'None of the emails were deleted.', 'The emails were not archived.', "The reply wasn't sent.", 'I have not archived anything.',
    'I could not find who sent it.', 'You sent the quotation on Monday.', 'I prepared 2 emails to mark as read; they wait for your approval.', 'If I archived them, they would leave your Inbox.',
    'The email was moved to Trash by Tom.', 'The reply was sent on Monday.', 'The emails were already archived.', 'Tom wrote: "I sent the invoice and archived it."', 'Tom wrote \u201CI have booked the room\u201D.',
    'Sent mail to Priya: none in the last week.', 'I added up the three invoices.', 'I created a list of filters.', 'I found that Tom wrote a reply and sent it.', 'I looked for the calls you wanted.', 'Nothing was changed.', 'Done with nothing to change.', 'Finished reading 20 emails; Tom wrote twice.',
  ])('shows what is no claim, also after a request: %s', text => {
    for (const done of [NOTHING, REQUEST]) expect(claimsUnmadeChange('message', text, done)).toBe(false);
  });
  // Breaks: a fact checked against its quote is refused for telling what happened to the mail.
  it.each(['Your reply to Neha has been sent.', 'The email has been moved to Archive.', 'The two emails were archived.'])('shows a fact about the mail: %s', text => {
    expect(claimsUnmadeChange('fact', text, REQUEST)).toBe(false);
  });

  // Breaks: a true report is refused; or one change that was made lets the model claim it sent mail, or an Undo.
  it('goes by what was really done', () => {
    const changed = { changed: true, undone: false, requested: true };
    for (const text of ['I archived them.', 'Archived 2 emails.', 'Done.', 'The label was added.']) expect(claimsUnmadeChange('message', text, changed)).toBe(false);
    expect(claimsUnmadeChange('message', 'I undid it.', changed)).toBe(true);
    expect(claimsUnmadeChange('message', 'I undid it.', { ...changed, undone: true })).toBe(false);
    for (const text of ['I sent the reply.', 'Your reply was sent.', 'The meeting was cancelled.']) expect(claimsUnmadeChange('message', text, { ...changed, undone: true })).toBe(true);
  });

  // Breaks: a long answer or question freezes the main process.
  it('reads a hostile text in bounded time', () => {
    const start = performance.now();
    for (const text of ['I have just '.repeat(3000), `The emails from ${'a '.repeat(20_000)}`, '"'.repeat(20_000), 'I found '.repeat(5000), 'can you '.repeat(5000), 'yes '.repeat(20_000) + 'x', 'ok.'.repeat(20_000) + 'x', `report ${'report '.repeat(5000)}`]) {
      claimsUnmadeChange('message', text, REQUEST);
      asksForChange(text);
    }
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});

describe('whether the user asked for a change', () => {
  // Breaks: a false "Your reply was sent." is taken for a sentence about the mail, or the other way round.
  it.each([
    ['Archive all mail from Neha', true], ['Find the mail from Tom and archive it', true], ['Can you please label this Travel?', true], ["I'd like you to delete the newsletters", true], ['Reply to Tom that I agree', true],
    ['Which ones are old? Delete them.', true], ['Yes', true], ['Yes please, go ahead.', true], ['ok do both', true], ['Yes archive them', true], ['Do it', true], ['Undo that', true], ['Find the mail about the prize and report it as spam', true],
    ['Which mails are in my archive, trash and spam?', false], ['Which mails did I answer, forward or cancel?', false], ['Tom asks: reply today. Why?', false], ['Look in archive and trash for the offer from Olaf', false], ['Summarise the thread: delete account request', false], ['Did I archive the mail from Neha?', false], ['Did I write to Priya last week?', false], ['Was my reply to Tom sent?', false], ['Show me the report Tom sent', false], ['Send me a list of open invoices', false],
    ['What do I need to answer?', false], ['OK, which ones did you archive?', false], ['ok thanks', false], ['Read the mail from Tom and report what he wants', false], ['Read it and answer in German', false], ['List the invoices and add up the amounts', false], ['Find out if I need to reply to Tom', false], ['Where is the email with the label Travel?', false],
  ])('%s: %s', (question, asked) => {
    expect(asksForChange(question)).toBe(asked);
  });
});

describe('what a fact says about a calendar event', () => {
  const line = (title: string, time: 'past' | 'upcoming', status = 'accepted') => `Tue 27 Oct 2026, 10:00\u201310:30 | ${time} | ${status} | Title: ${title} | Organizer: Tom <tom@partner.example>`;
  const fact = (text: string, ...quotes: string[]): InboxAssistantGroundedFact => ({ text, sourceIds: ['T1'], quotes: quotes.map(quote => ({ sourceId: 'T1', text: quote })) });
  const roof = line('Roof inspection', 'upcoming');
  const sync = line('Budget sync', 'past');
  const gone = line('Team call', 'upcoming', 'CANCELLED');

  // Breaks: the user reads that a meeting was cancelled that is on, or waits for one that is over.
  it.each([
    ['Roof inspection was cancelled.', roof], ['The roof inspection has been called off.', roof], ['No, the roof inspection was cancelled.', roof],
    ['Your next meeting is the budget sync.', sync], ['The budget sync is upcoming.', sync], ['The team call is coming up.', gone],
  ])('refuses the opposite of the line it quotes: %s', (text, quoted) => {
    expect(contradictsEventStatus(fact(text, quoted.slice(-60)), [roof, sync, gone])).toBe(true);
  });

  // Breaks: a true fact is thrown away because of a word in the event's title, or in a denial.
  it.each([
    ['You had the Cancellation policy review on 27 October.', line('Cancellation policy review', 'past')], ['The cancelled orders review is on Tuesday.', line('Cancelled Orders Review', 'upcoming')],
    ['The next meeting planning was on 27 October.', line('Next meeting planning', 'past')],
    ['The budget sync stands; nothing was cancelled.', sync], ['The budget sync is no longer cancelled.', sync], ["The budget sync wasn't cancelled.", sync], ['It is unclear whether the budget sync was cancelled.', sync],
    ['The budget sync replaced the cancelled call.', sync], ['The budget sync was the last one; there is no upcoming meeting with Tom.', sync],
    ['The team call was cancelled.', gone], ['The roof inspection is upcoming.', roof], ['The budget sync took place.', sync],
  ])('keeps a true fact: %s', (text, quoted) => {
    expect(contradictsEventStatus(fact(text, quoted.slice(-60)), [quoted])).toBe(false);
  });

  // Breaks: what a newer mail says about the event is refused because the calendar does not know it yet.
  it('trusts another quote that says it, and says nothing about mail alone', () => {
    expect(contradictsEventStatus(fact('Roof inspection was cancelled.', roof.slice(-60), 'Cancellation: the roof inspection'), [roof])).toBe(false);
    expect(contradictsEventStatus(fact('The budget sync is upcoming.', sync.slice(-60), 'Reminder: upcoming budget sync'), [sync])).toBe(false);
    expect(contradictsEventStatus(fact('Roof inspection was cancelled.', 'the roof inspection is off'), [roof])).toBe(false);
    expect(contradictsEventStatus(fact('Roof inspection was cancelled.', 'anything'), [])).toBe(false);
  });
});
