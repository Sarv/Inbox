// @vitest-environment happy-dom
import { afterEach, describe, it, expect, vi } from 'vitest';

import { quotesMessage, splitQuotedDraft, stripQuotedContent, stripQuotedContentOf } from '../../../../../src/components/email-detail/utils';

const visible = (html: string) =>
  html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

describe('stripQuotedContent (HTML)', () => {
  it('does NOT hide a content blockquote preceded by a bare "X wrote:" (the task-tracker notification bug)', () => {
    const body = `
      <div>
        <p><b>Sohum Jadeja</b> commented on this task.</p>
        <p>Sohum Jadeja wrote:</p>
        <blockquote style="border-left:2px solid #ccc;padding-left:8px">
          The actual comment text that the user needs to read.
        </blockquote>
      </div>`;
    const { newContent, hasQuoted } = stripQuotedContent(body, true);
    expect(hasQuoted).toBe(false);
    expect(visible(newContent)).toContain('actual comment text');
  });

  it('collapses a Gmail reply quote', () => {
    const body = `<div>My reply here.</div><div class="gmail_quote"><blockquote>old message</blockquote></div>`;
    const { newContent, hasQuoted } = stripQuotedContent(body, true);
    expect(hasQuoted).toBe(true);
    expect(visible(newContent)).toBe('My reply here.');
    expect(visible(newContent)).not.toContain('old message');
  });

  it('collapses an Apple Mail cite blockquote but keeps the reply', () => {
    const body = `<div>Thanks!</div><blockquote type="cite">quoted original</blockquote>`;
    const { newContent, hasQuoted } = stripQuotedContent(body, true);
    expect(hasQuoted).toBe(true);
    expect(visible(newContent)).toContain('Thanks!');
    expect(visible(newContent)).not.toContain('quoted original');
  });

  it('collapses an "On ... wrote:" attribution and everything after it', () => {
    const body = `<p>See below.</p><p>On Mon, Jan 1, 2026 at 9:00 AM, Bob &lt;b@x.com&gt; wrote:</p><div>the older thread</div>`;
    const { newContent, hasQuoted } = stripQuotedContent(body, true);
    expect(hasQuoted).toBe(true);
    expect(visible(newContent)).toBe('See below.');
    expect(visible(newContent)).not.toContain('older thread');
  });

  // What stands after the quote stays too: it may be the answer, and nothing in
  // the markup tells an answer from a footer.
  it('preserves the content around the quote (no "half the email vanished")', () => {
    const body = `<div><p>Intro line.</p><div class="gmail_quote">quoted</div></div><div>after the quote</div>`;
    const { newContent } = stripQuotedContent(body, true);
    expect(visible(newContent)).toBe('Intro line. after the quote');
  });

  // Breaks: a colleague's answer written under the quote opens as "(no content)".
  it.each([
    ['Apple Mail', '<div>On 1 Dec 2026, at 10:00, Ann &lt;ann@example.org&gt; wrote:</div><br><blockquote type="cite"><p>Monday?</p></blockquote><div>Yes, Monday.</div>'],
    ['Gmail', '<div class="gmail_quote"><div class="gmail_attr">On Tue, 1 Dec 2026, Ann wrote:</div><blockquote class="gmail_quote">Monday?</blockquote></div><div>Yes, Monday.</div>'],
    ['an introduction in a wrapper of its own', '<div><p><span>On Tue, Ann <b>wrote:</b></span></p></div>\n<blockquote type="cite">Monday?</blockquote>Yes, Monday.'],
  ])('keeps an answer below the quote (%s)', (_name, body) => {
    const { newContent, hasQuoted } = stripQuotedContent(body, true);
    expect(visible(newContent)).toBe('Yes, Monday.');
    expect(hasQuoted).toBe(true);
  });

  // Breaks: only the greeting shows, and the answers between the quotes are gone.
  it('keeps the answers written between the quotes, inside Gmail\'s own box too', () => {
    const parts = '<blockquote type="cite">Monday?</blockquote><div>Yes.</div><blockquote type="cite">Tuesday?</blockquote><div>No.</div>';
    expect(visible(stripQuotedContent(`<div>Hi,</div>${parts}`, true).newContent)).toBe('Hi, Yes. No.');
    const gmail = `<div>Hi,</div><div class="gmail_quote">On Tue, Ann wrote:<br>${parts.replace(/ type="cite"/g, ' class="gmail_quote"')}</div>`;
    const { newContent } = stripQuotedContent(gmail, true);
    expect(visible(newContent)).toMatch(/^Hi, .*Yes\. No\.$/);
    expect(visible(newContent)).not.toMatch(/Monday|Tuesday/);
  });

  // Breaks: a contract forwarded without a word shows an empty box, or a mail
  // whose sender adds only a signature shows nothing but the signature.
  it.each([
    '<div dir="ltr"><br><br><div class="gmail_quote"><div class="gmail_attr">---------- Forwarded message ---------<br>From: Ann</div><p>The contract</p><blockquote>older</blockquote></div></div>',
    '<div class="gmail_signature">Bob</div><div class="gmail_quote"><blockquote>The contract</blockquote></div>',
    '<div id="divRplyFwdMsg">From: Ann</div><div>The contract</div>',
  ])('shows the whole body when nothing would be left', (body) => {
    expect(stripQuotedContent(body, true)).toEqual({ newContent: body, hasQuoted: false });
  });

  // Breaks: Outlook's quote, which is everything after a mark, shows under every reply.
  it('still hides everything after a mark that has no end', () => {
    const { newContent } = stripQuotedContent('<p>Fine.</p><div id="divRplyFwdMsg">From: Ann</div><div>Older</div><blockquote type="cite">oldest</blockquote><p>end</p>', true);
    expect(visible(newContent)).toBe('Fine.');
  });

  // Breaks: a crafted mail of thousands of quotes holds the window while it is cut.
  it('takes a bounded number of quotes out one by one, and the rest at once', () => {
    const body = `<p>Fine.</p>${'<blockquote type="cite">x</blockquote>\n'.repeat(3_000)}<p>end</p>`;
    const { newContent, hasQuoted } = stripQuotedContent(body, true);
    expect(visible(newContent)).toBe('Fine.');
    expect(hasQuoted).toBe(true);
  });

  it('leaves a plain email with no quote untouched', () => {
    const body = `<div><p>Just a normal message.</p></div>`;
    const { newContent, hasQuoted } = stripQuotedContent(body, true);
    expect(hasQuoted).toBe(false);
    expect(visible(newContent)).toBe('Just a normal message.');
  });
});

describe('stripQuotedContentOf — once per message body', () => {
  afterEach(() => vi.restoreAllMocks());

  const REPLY = `<div>My reply here.</div><div class="gmail_quote"><blockquote>old message</blockquote></div>`;

  // Breaks: the thread list re-parses every expanded reply on every render —
  // each body that lands and each spinner re-renders it — which in a long
  // reply chain (every body the whole conversation) held the reader for seconds.
  it('parses a body once, however often it is asked', () => {
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');

    for (let i = 0; i < 5; i += 1) stripQuotedContentOf('strip-once', REPLY, true);

    expect(parse).toHaveBeenCalledTimes(1);
  });

  // Breaks: the memo changes what the reader sees — it may only change how
  // often the strip runs.
  it('gives exactly what stripQuotedContent gives', () => {
    expect(stripQuotedContentOf('strip-same', REPLY, true)).toEqual(stripQuotedContent(REPLY, true));
    expect(stripQuotedContentOf('strip-same-text', '> quoted\nmine', false)).toEqual(stripQuotedContent('> quoted\nmine', false));
  });

  // Breaks: a body that lands or changes keeps showing the old body's strip.
  it('strips again when the body or its kind changes', () => {
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');

    stripQuotedContentOf('strip-changed', '', true);
    const landed = stripQuotedContentOf('strip-changed', REPLY, true);
    const asText = stripQuotedContentOf('strip-changed', REPLY, false);

    expect(landed.hasQuoted).toBe(true);
    expect(asText).toEqual(stripQuotedContent(REPLY, false));
    expect(parse).toHaveBeenCalledTimes(1); // the empty body and the text one need no parse
  });
});

describe('a saved draft that has the message it answers in it (W-4)', () => {
  const QUOTE = '<blockquote type="cite">Monday?</blockquote>';

  // THE regression: a reply begun on the phone and finished here went out with the
  // whole message under it twice. Not taking the user's own quote for the message
  // keeps the quote of a reply written here.
  it.each([
    ['Apple Mail', `<div>Yes.</div><br>${QUOTE}`, true],
    ['Gmail, in German', '<div>Ja.</div><div class="gmail_quote"><div class="gmail_attr">Am Di., 1. Dez. 2026 schrieb Ann:</div><blockquote class="gmail_quote">Montag?</blockquote></div>', true],
    ['Outlook', '<div>Yes.</div><div id="appendonsend"></div><div id="divRplyFwdMsg"><b>From:</b> Ann</div><div>Monday?</div>', true],
    ['the line that names the sender alone', '<p>Yes.</p><p>On Tue, 1 Dec 2026 at 10:00, Ann wrote:</p><p>Monday?</p>', true],
    ['the quote button here', '<p>You asked:</p><blockquote><p>Monday?</p></blockquote><p>Yes.</p>', false],
    ['no quote', '<p>Yes.</p>', false],
    ['nothing', '', false],
  ])('knows it: %s', (_name, html, quotes) => {
    expect(quotesMessage(html)).toBe(quotes);
    if (!quotes) expect(splitQuotedDraft(html)).toEqual({ note: html, quote: '' });
  });

  // Breaks: the signature stands at the very end, under somebody else's words, or
  // between the line that names the sender and what he wrote.
  it.each([
    [`<p>Yes.</p>${QUOTE}<p></p>`, '<p>Yes.</p>', `${QUOTE}<p></p>`],
    [`Yes.${QUOTE}`, 'Yes.', QUOTE],
    [`<p>Ja.</p><p>Am Di., 1. Dez. 2026 schrieb Ann:</p>${QUOTE}`, '<p>Ja.</p>', `<p>Am Di., 1. Dez. 2026 schrieb Ann:</p>${QUOTE}`],
    [`<p>See what you asked:</p>${QUOTE}`, '<p>See what you asked:</p>', QUOTE],
    ['<p>Yes.</p><div><p>On Tue, Ann wrote:</p></div><p>Monday?</p>', '<p>Yes.</p>', '<div><p>On Tue, Ann wrote:</p></div><p>Monday?</p>'],
  ])('cuts %s where the message begins', (html, note, quote) => {
    expect(splitQuotedDraft(html)).toEqual({ note, quote });
  });

  // Breaks: answers between the lines or below them are cut off from their place,
  // or the signature stands above them. It comes last then, and nothing moves.
  it.each([
    ['below', `<p>Hi,</p>${QUOTE}<p>Yes, Monday.</p>`],
    ['between the lines', `<p>Hi,</p>${QUOTE}<p>Yes.</p>${QUOTE}`],
    ['nowhere', `<p> </p>${QUOTE}`],
    ['in one block with it', `<div>Yes.<br>${QUOTE}</div>`],
  ])('leaves a draft written %s in one piece', (_where, html) => {
    expect(splitQuotedDraft(html)).toEqual({ note: html, quote: '' });
  });
});
