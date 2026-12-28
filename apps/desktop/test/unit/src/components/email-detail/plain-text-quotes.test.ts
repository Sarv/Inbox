// @vitest-environment happy-dom
import { threadToMessages } from '@sarv-in/email-chat-view/transform';
import { describe, expect, it } from 'vitest';

import { plainTextToChatHtml, textRunsOf, withoutQuotedText, withoutTextSignature } from '../../../../../src/components/email-detail/plain-text-quotes';
import { stripQuotedContent } from '../../../../../src/components/email-detail/utils';

const kinds = (text: string) => textRunsOf(text).map((run) => run.kind);

describe('textRunsOf', () => {
  // Breaks: characters of a message are lost or doubled between the runs.
  it('cuts the text without losing a character', () => {
    const text = 'Hi,\n\nOn 1 Dec Ann wrote:\n> a\n>> b\n\nYes.\n\nSent from my phone\n-- \nlist';
    expect(textRunsOf(text).map((run) => run.text).join('\n')).toBe(text);
    expect(textRunsOf('')).toEqual([{ kind: 'own', text: '' }]);
  });

  // Breaks: prose that merely looks like a mark hides the rest of the message.
  it('takes only real marks for marks', () => {
    expect(kinds('From: Monday we are closed.\nSee you')).toEqual(['own']);
    expect(kinds('On Monday we met.\nShe wrote:\nmy own next line')).toEqual(['own']);
    expect(kinds(`On ${'x'.repeat(500)}\nwrote:\n> q`)).toEqual(['own', 'quoted']);
    expect(kinds('On Monday we met.\n\nAnn wrote:\n> q')).toEqual(['own', 'quoted']);
    expect(kinds('a -- b\n--\nnot below a quote')).toEqual(['own']);
  });

  // Breaks: older mail pasted below without `>` marks shows under every reply.
  it.each([
    'Fine.\nOn Tue, 1 Dec 2026, Ann wrote:\nolder',
    'Fine.\n-----Original Message-----\nolder',
    'Fine.\n---------- Forwarded message ---------\nolder',
    'Fine.\nFrom: Ann <ann@example.org>\nSent: Tuesday\nTo: Bob\nolder',
  ])('takes everything after an unmarked quote for older mail', (text) => {
    expect(kinds(text)).toEqual(['own', 'history']);
  });

  // Breaks: the introduction of a quote, wrapped by the mail program, stays as a stray line.
  it('recognises an introduction broken over lines, with a blank line below it', () => {
    expect(kinds('Fine.\nOn Tue, 1 Dec 2026 at 10:00, Ann Example\n<ann@example.org>\nwrote:\n\n> q')).toEqual(['own', 'attribution', 'own', 'quoted']);
  });
});

describe('withoutQuotedText', () => {
  // Breaks: an answer below the quote, or between the quotes, opens as "(no content)" or as "Hi,".
  it('hides only the quoted lines', () => {
    expect(withoutQuotedText('On 1 Dec Ann wrote:\n> Monday?\n\nYes, Monday.')).toEqual({ newContent: 'Yes, Monday.', hasQuoted: true });
    expect(withoutQuotedText('Hi,\n\n> Monday?\n\nYes.\n\n> Tuesday?\n\nNo.')).toEqual({ newContent: 'Hi,\n\nYes.\n\nNo.', hasQuoted: true });
    expect(withoutQuotedText('Fine.\r\n\r\n> Monday?\r\n').newContent).toBe('Fine.');
  });

  // Breaks: "Sent from my phone" above the answer hides the answer.
  it('hides a "Sent from" line and nothing after it', () => {
    expect(withoutQuotedText('Ok.\n\nSent from my phone\n\nP.S. bring keys')).toEqual({ newContent: 'Ok.\n\nP.S. bring keys', hasQuoted: true });
  });

  // Breaks: a mailing list's footer counts as the answer, so a mail forwarded
  // without a word shows the footer and not the mail.
  it('does not take a footer below the quote for an answer', () => {
    expect(withoutQuotedText('Fine.\n> q\n_______________\nlist@example.org')).toEqual({ newContent: 'Fine.', hasQuoted: true });
    const forward = '> the contract\n-- \nlist@example.org';
    expect(withoutQuotedText(forward)).toEqual({ newContent: forward, hasQuoted: false });
  });

  // Breaks: a mail forwarded without a word shows an empty box.
  it('shows the whole text when nothing would be left, and one with no quote as it is', () => {
    for (const text of ['> all quoted', 'Begin forwarded message:\nolder', 'Hello\n\n\n\nBob', '']) {
      expect(withoutQuotedText(text)).toEqual({ newContent: text, hasQuoted: false });
    }
  });

  // Breaks: the reader's own strip goes back to its old rule for text.
  it('is what the reader uses for a text body', () => {
    expect(stripQuotedContent('> Monday?\nYes.', false)).toEqual({ newContent: 'Yes.', hasQuoted: true });
  });
});

describe('plainTextToChatHtml, read by the chat library', () => {
  const FIRST = 'Hello Bob,\n1. Ship it\n2. See <https://example.org/plan?id=1&x=2>\n\nTell me.\nAnn';
  const bubbles = (answer: string) => threadToMessages(
    [
      { id: '1', fromAddress: 'ann@example.org', date: 1_796_119_200, body: plainTextToChatHtml(FIRST) },
      { id: '2', fromAddress: 'bob@example.org', date: 1_796_129_200, body: plainTextToChatHtml(answer) },
    ],
    { dateUnit: 's', currentUserAddress: 'bob@example.org' },
  ).map((message) => {
    const holder = document.createElement('div');
    holder.innerHTML = (message.body ?? '').replace(/<br>/g, '\n');
    return { id: message.id, text: (holder.textContent ?? '').trim(), links: [...holder.querySelectorAll('a')].map((a) => a.getAttribute('href')) };
  });
  const quoted = FIRST.split('\n').map((line) => `> ${line}`).join('\n');

  // Breaks: a text mail in the chat is one run-on paragraph without its links.
  it('keeps the lines and the links', () => {
    expect(bubbles('Fine.')[0]).toEqual({ id: '1', text: FIRST, links: ['https://example.org/plan?id=1&x=2'] });
  });

  // Breaks: every text reply shows the whole conversation again, or the quoted
  // message appears as a second bubble of its own.
  it.each([
    ['one line', 'On Tue, 1 Dec 2026 at 10:00, Ann <ann@example.org> wrote:'],
    ['broken over lines', 'On Tue, 1 Dec 2026 at 10:00, Ann Example\n<ann@example.org> wrote:'],
  ])('lets the library cut the history below an introduction on %s', (_name, introduction) => {
    const list = bubbles(`Fine with me.\nSee you.\n\n${introduction}\n${quoted}\n`);
    expect(list.map((bubble) => bubble.id)).toEqual(['1', '2']);
    expect(list[1]!.text).toBe('Fine with me.\nSee you.');
  });

  // Breaks: an answer below or between the quotes disappears from the chat, or
  // shows as something the other person wrote.
  it.each([
    ['below', `On Tue, 1 Dec 2026 at 10:00, Ann <ann@example.org> wrote:\n${quoted}\n\nMy answer.`],
    ['below a sign-off in', `On Tue, 1 Dec 2026 at 10:00, Ann <ann@example.org> wrote:\n> 1. Ship it\n>\n> Thanks,\n> Ann\n\nMy answer.`],
    ['between', `Hi Ann,\n\nOn Tue, 1 Dec 2026 at 10:00, Ann <ann@example.org> wrote:\n> 1. Ship it\n\nMy answer.\n\n> Thanks\n\nWelcome.`],
  ])('keeps an answer written %s the quotes, as its sender\'s', (_name, answer) => {
    const list = bubbles(answer);
    expect(list.map((bubble) => bubble.id)).toEqual(['1', '2']);
    expect(list[1]!.text).toContain('My answer.');
    expect(list[1]!.text).toContain('1. Ship it');
  });

  // Breaks: text a sender typed becomes markup, or a mail quoted a thousand deep
  // overflows the stack.
  it('is only ever text, however deep it quotes', () => {
    const html = plainTextToChatHtml(`${'>'.repeat(5_000)} <img src=x onerror=alert(1)>\n${'> '.repeat(500)}deep`);
    expect(html).not.toContain('<img');
    expect(html.match(/<blockquote/g)!.length).toBeLessThanOrEqual(16);
  });
});


/** "Hide signatures in messages", for mail that is plain text. */
describe('withoutTextSignature', () => {
  // THE regression (LT-086): the setting did nothing for plain-text mail, and offered no button.
  it.each([
    ['under the text', 'Hi Asha,\n\nthe report is in.\n\n-- \nPaula Stone\nQuarry Ltd\n', 'Hi Asha,\n\nthe report is in.'],
    ['of a mail from Windows', 'Hi.\r\n-- \r\nPaula', 'Hi.'],
    ['with a phone\'s own line below it', 'Hi.\n-- \nPaula\nSent from my phone', 'Hi.'],
    ['below the last of two rules', 'One\n--\nTwo\n-- \nPaula', 'One\n--\nTwo'],
  ])('takes out the signature %s', (_what, text, left) => {
    expect(withoutTextSignature(text)).toEqual({ newContent: left, hasSignature: true });
  });

  // Breaks: hiding the signature hides the mail that is quoted below it, or the signature somebody
  // else has in there is taken for the sender's.
  it('leaves quoted mail where it is, with its own signatures', () => {
    const quote = 'On Tue, 1 Dec 2026, Ann wrote:\n> Is it in?\n> -- \n> Ann';
    expect(withoutTextSignature(`Yes.\n\n-- \nPaula\n\n${quote}`)).toEqual({ newContent: `Yes.\n\n${quote}`, hasSignature: true });
    expect(withoutTextSignature(`Yes.\n\n${quote}`)).toEqual({ newContent: `Yes.\n\n${quote}`, hasSignature: false });
    // A list's lines below the quote.
    expect(withoutTextSignature(`Yes.\n${quote}\n-- \nTo leave the list, write to it.`)).toEqual({ newContent: `Yes.\n${quote}`, hasSignature: true });
  });

  // Breaks: text the sender wrote is behind a button that says "Show signature", or the mail is empty.
  it.each([
    ['no mark', 'Hi.\nPaula'],
    ['a mark with nothing under it', 'Hi.\n-- \n\n'],
    ['a mark inside a line', 'a -- b\nfrom 1 -- 2'],
    ['nothing but a signature', '-- \nPaula Stone'],
    ['nothing but a signature above a quote', '-- \nPaula\n\nOn Tue, 1 Dec 2026, Ann wrote:\n> Hi'],
    // A dividing line. What stood below it, half of the mail, was hidden behind "Show signature".
    ['a rule between two choices', 'Option one: we meet on Monday.\n--\nOption two: we meet on Tuesday.\n\nPlease answer by tonight, otherwise the room is gone.'],
    ['a rule below a heading', 'Minutes\r\n--\r\nThe board agreed to pay 4,000.\r\nDeadline: 3 January.'],
    ['rules between three points', '1. apples\n--\n2. pears\n--\n3. plums, and please buy them today'],
    ['a rule with more than one blank after it, or before it', 'One\n--  \nTwo\n -- \nThree\n--\t\nFour'],
    ['a rule under a real mark with nothing in between', 'One\n-- \n\n'],
    // Some programs take the space off a real mark: nothing tells the two apart.
    ['a mark that has lost its space', 'The report is in.\n--\nPaula Stone'],
    ['nothing at all', ''],
  ])('hides nothing in a text with %s', (_what, text) => {
    expect(withoutTextSignature(text)).toEqual({ newContent: text, hasSignature: false });
  });

  // Breaks: a crafted mail stops the window: these take minutes when each blank is a new start.
  it('reads a hostile text in one pass', () => {
    const blanks = ' '.repeat(200_000);
    expect(withoutTextSignature(`Hi.${blanks}!\n-- \nPaula`)).toEqual({ newContent: `Hi.${blanks}!`, hasSignature: true });
    const marks = '-- \n'.repeat(50_000);
    expect(withoutTextSignature(`Hi.\n${marks}Paula`).hasSignature).toBe(true);
  });

  // Breaks: a signature with a long legal notice, under the real mark, is shown after all.
  it('takes a long signature under the full mark', () => {
    expect(withoutTextSignature(`Hi.\n-- \n${'notice\n'.repeat(40)}`)).toEqual({ newContent: 'Hi.', hasSignature: true });
  });
});
