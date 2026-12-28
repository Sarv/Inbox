import { type InboxAssistantGroundedFact, quoteComparisonText } from './inbox-assistant-answer';
import { asksToChangeMail, englishOrders } from './inbox-assistant-change-request';

/**
 * What the Inbox Agent's own words say that the host can tell is not so: a change it did not
 * make, or the opposite of the calendar line it quotes. English wordings only, as the prompt
 * is English; text with no checked fact carries the `unsourced` mark in every language, and a
 * change that waits says so on screen whatever the text says.
 */

/** What was really done: `requested` limits it to this request, whose report the text is then. */
export interface MadeChanges { changed: boolean; undone: boolean; requested?: boolean }

const ADVERBS = '(?:(?:just|now|also|then|all|both|successfully)\\s+)*';
/** At most two words between a verb and what it was done to: "added the label", "created a new filter". */
const FEW_WORDS = '(?:[\\w"\'\u2019-]+\\s+){0,2}';
const TAGS = '(?:labels?|tags?|categor(?:y|ies)|stars?|filters?|rules?|reminders?)\\b';
const DATES = '(?:meetings?|calls?|appointments?|events?|invitations?|invites?)\\b(?!\\s+(?:e-?mails?|messages?|mail|invitations?|reminders?|request)\\b)';
const CHANGED = '(?:archived|unarchived|deleted|trashed|moved|marked|starred|unstarred|labell?ed|unlabell?ed|tagged|snoozed|unsnoozed|blocked|unblocked|reported|restored)\\b';
const UNDONE = '(?:undid|undone|reverted)\\b';
// The agent has no tool for any of these. "Sent mail" and "Sent items" are places, not claims.
const SENT = '(?:sent(?!\\s+(?:mail|items?|folder)\\b)|replied|forwarded|e-?mailed|unsubscribed|accepted|declined|booked)\\b';
/** Every way to say each kind, with what it was done to where the verb alone could mean anything. */
const DID = {
  change: `${CHANGED}|(?:added|applied|assigned|removed|created|changed|updated|put|set(?:\\s+up)?)\\s+${FEW_WORDS}${TAGS}`
    + '|(?:put|filed|placed)\\s+(?:it|them|these|those|both|all|the)\\s+[^.!?\\n]{0,40}\\b(?:folder|trash|archive|spam|bin)\\b',
  undo: UNDONE,
  never: `${SENT}|(?:scheduled|rescheduled|cancell?ed|created|added|arranged|set\\s+up)\\s+${FEW_WORDS}${DATES}`,
};
type Claims = Record<keyof typeof DID, RegExp>;

const ME = '(?<!\\b(?:whether|if|unless|until|before|once)\\s)\\bI(?:[\'\u2019]ve|\\s+have)?\\s+';
/** "I archived \u2026", "I've gone ahead and labelled it", "I found the mail and archived it". */
const byMe = (did: string): RegExp => new RegExp(
  `${ME}${ADVERBS}(?:(?:went|gone)\\s+ahead\\s+and\\s+${ADVERBS})?(?:${did})`
  + `|${ME}(?:found|checked|looked|searched|read|opened|reviewed|picked|selected|took)\\b(?:(?!\\b(?:that|who|which|where)\\b)[^.!?\\n]){1,80}\\band\\s+${ADVERBS}(?:${did})\\s+(?:it|them|these|those|both|everything)\\b`, 'i');
const BY_ME: Claims = { change: byMe(DID.change), undo: byMe(DID.undo), never: byMe(DID.never) };

/** "The emails from Neha were archived", "It has been undone". */
const passive = (things: string, did: string): string => `\\b(?:${things})\\b(?:\\s+(?:from|to|about|with|in|for)\\b[^.!?\\n]{1,60}?)?\\s+(?:(?:has|have)\\s+${ADVERBS}been|was|were|(?:is|are)\\s+now)\\s+${ADVERBS}${did}`;
const MAIL = 'e-?mails?|messages?|mail|conversations?|threads?|changes?|reply|replies|answer|response|sender|they|it|both|all|everything|these|those';
const PASSIVE: Claims = {
  change: new RegExp(`${passive(MAIL, CHANGED)}|${passive('labels?|tags?|category|stars?|filters?|rules?|reminders?', '(?:added|applied|assigned|removed|created|changed|updated|deleted|set)\\b')}`, 'i'),
  undo: new RegExp(passive(MAIL, UNDONE), 'i'),
  never: new RegExp(`${passive(MAIL, SENT)}|${passive('meetings?|call|appointment|event|invitation', '(?:scheduled|rescheduled|cancell?ed|created|booked|sent|accepted|declined)\\b')}`, 'i'),
};
/** "Archived 2 emails." */
const bare = (did: string): RegExp => new RegExp(`^\\W*${ADVERBS}(?:${did})`, 'i');
const BARE: Claims = { change: bare(DID.change), undo: bare(DID.undo), never: bare(DID.never) };
/** "Done.", "All set: …"; not "Done with nothing to change". */
const FINISHED = /^\W*(?:all\s+)?(?:done|set|finished)(?=\s*(?:$|[^\w\s]))/i;

/** Not a report of something done: "no emails were archived", "I cannot tell whether it was sent". */
const NOT_DONE = /\b(?:no|not|never|none|nothing|neither|nor|cannot|whether|if|unless|until|once|when|before|after|can|could|would|should|will|may|might|must)\b|n['\u2019]t\b/i;
/** Nor of something done just now: "it was moved by Tom", "the reply was sent on Monday". */
const EARLIER = /\b(?:yesterday|earlier|ago|last|by\s+(?!me\b)|on\s+(?:\d|(?:mon|tues|wednes|thurs|fri|satur|sun)day))/i;

/** What stands in quotation marks is somebody else's: Tom wrote "I sent it on Monday". */
const withoutQuotations = (text: string): string => text.replace(/"[^"\n]{0,400}"|\u201C[^\u201D\n]{0,400}\u201D/g, ' "" ');

/**
 * Whether the assistant says it changed, undid or sent something that did not happen: the
 * host knows what was applied (`changed`) and put back (`undone`). A sentence about the mail
 * itself ("The email has been moved to Trash, so it is not in your Inbox") says the same
 * words, so without an "I" it is a claim only as the report on a change the user asked for.
 */
export function claimsUnmadeChange(kind: 'fact' | 'message', text: string, done: MadeChanges): boolean {
  const said = withoutQuotations(text);
  const unmade = (claims: Claims, value: string): RegExpExecArray | null =>
    claims.never.exec(value) ?? (done.undone ? null : claims.undo.exec(value)) ?? (done.changed ? null : claims.change.exec(value));
  if (unmade(BY_ME, said)) return true;
  if (kind === 'fact' || !done.requested) return false;
  const sentences = said.split(/[.!?;\n]+/);
  if (!done.changed && !done.undone && FINISHED.test(said) && !NOT_DONE.test(sentences[0]!)) return true;
  return sentences.some(sentence => {
    const now = (part: string, claim: RegExpExecArray | null): boolean => {
      const end = claim ? claim.index + claim[0].length : 0;
      return !!claim && !NOT_DONE.test(part.slice(0, end)) && !EARLIER.test(part.slice(end));
    };
    return now(sentence, unmade(BARE, sentence)) || sentence.split(/[,:]/).some(clause => now(clause, unmade(PASSIVE, clause)));
  });
}

/** What a user can ask for besides a change to mail (`asksToChangeMail`), from its verb on. */
const ASKED = new RegExp('^(?:block|unblock|trust|report(?=.*\\b(?:spam|junk|phishing)\\b)|remove|move|put|add|label|categori[sz]e'
  + '|send|reply|respond|answer|forward|e-?mail|unsubscribe|accept|decline|book|schedule|reschedule|cancel|invite)\\b'
  // "send me a list", "answer in German", "add up the amounts" ask for words, not for a change.
  + '(?!\\s+(?:me|us|up|in|with|only|briefly|if|whether|who|what|when|why|how|(?:my|the|this|these)\\s+questions?)\\b)', 'i');
/** The whole message is a yes. "OK, which ones did you archive?" and "OK thanks" ask for no change. */
const CONFIRMED = /^\W*(?:(?:yes|yep|yeah|sure|ok|okay|please|go ahead|do (?:it|that|so|them|both|all)|proceed)\W*)+$/i;

/** Whether the user asked for something to be done to mail, and not about it: "Archive it", not "Did I archive it?". */
export function asksForChange(question: string): boolean {
  return CONFIRMED.test(question) || asksToChangeMail(question) || englishOrders(question).some(order => ASKED.test(order.text));
}

// "The cancelled call" names an event; "was cancelled" says something about one.
const SAYS_CANCELLED = /(?<!\b(?:the|a|an|any|that|this|your|our)\s)\bcancell?ed\b|\bcalled off\b/i;
const QUOTES_CANCELLED = /cancel|called off/i;
const SAYS_NOT_CANCELLED = /(?:\b(?:no|not|never|none|nothing|neither|nobody|without|whether|if|unless)\b(?!,)|n['\u2019]t\b)[^.]{0,40}\b(?:cancel|called off)/i;
const SAYS_UPCOMING = /\bupcoming\b|\bcoming up\b|\bnext\s+(?:meeting|call|appointment|event)\b/i;
const SAYS_NOT_UPCOMING = /(?:\b(?:no|not|never|none|nothing|neither|without|whether|if|unless)\b(?!,)|n['\u2019]t\b)[^.]{0,40}\b(?:upcoming|coming up|next)\b/i;

/**
 * Whether a fact says the opposite of the calendar lines it quotes: an event called
 * cancelled that is not, or upcoming that is over or cancelled. Only when every line
 * the quotes match disagrees, and no quote (say, from the cancellation mail) supports it.
 * What the event is called says nothing about it: "Cancelled orders review" may well be on.
 */
export function contradictsEventStatus(fact: InboxAssistantGroundedFact, calendarLines: readonly string[]): boolean {
  if (!calendarLines.length) return false;
  const quotes = fact.quotes.map(quote => quoteComparisonText(quote.text));
  const inLine = (line: string, quote: string): boolean => quoteComparisonText(line).includes(quote);
  const quoted = calendarLines.filter(line => quotes.some(quote => inLine(line, quote)));
  if (!quoted.length) return false;
  const titles = quoted.map(line => quoteComparisonText(/ \| Title: (.*?) \| Organizer: /.exec(line)?.[1] ?? '').toLowerCase()).filter(Boolean).sort((a, b) => b.length - a.length);
  const text = titles.reduce((rest, title) => rest.split(title).join(' '), quoteComparisonText(fact.text).toLowerCase());
  const cancelled = (line: string): boolean => line.includes(' | CANCELLED | ');
  const supported = (says: RegExp): boolean => quotes.some(quote => says.test(quote) && !quoted.some(line => inLine(line, quote)));
  if (SAYS_CANCELLED.test(text)) return !SAYS_NOT_CANCELLED.test(text) && !quoted.some(cancelled) && !supported(QUOTES_CANCELLED);
  return SAYS_UPCOMING.test(text) && !SAYS_NOT_UPCOMING.test(text) && !supported(SAYS_UPCOMING) && quoted.every(line => line.includes(' | past | ') || cancelled(line));
}
