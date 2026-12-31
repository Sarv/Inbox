import { describe, expect, it } from 'vitest';

import { LIST_BODY_CHARS } from '../../../../../../../packages/storage-node/src/repositories/body-storage';
import { previewText, SNIPPET_CHARS_PER_LINE, snippetText } from '../../../../../src/components/email-list/snippet-text';

// ---------------------------------------------------------------------------
// The body preview a list row shows (Appearance -> Message list).
//
// What breaks if this goes red: "None" still prints a preview, or a row is
// handed the WHOLE message body to lay out under a CSS clamp — once per row,
// on every render of a list that can hold hundreds of them.
// ---------------------------------------------------------------------------
const body = 'x'.repeat(5000);

describe('snippetText', () => {
  // THE REGRESSION: the "None" setting is the only thing that hides the
  // preview. Return text here and the option silently does nothing.
  it('shows nothing at all for zero lines', () => {
    expect(snippetText(body, 0)).toBe('');
  });

  // A negative count can only come from a corrupt stored value; it must read
  // as "none", never as "everything".
  it('shows nothing for a negative line count', () => {
    expect(snippetText(body, -1)).toBe('');
  });

  it('budgets one line of characters per line shown', () => {
    expect(snippetText(body, 1)).toHaveLength(SNIPPET_CHARS_PER_LINE);
    expect(snippetText(body, 2)).toHaveLength(SNIPPET_CHARS_PER_LINE * 2);
  });

  // Regression: the cut exists to keep a multi-kilobyte string out of the DOM.
  it('never hands a row the whole body', () => {
    expect(snippetText(body, 2).length).toBeLessThan(body.length);
  });

  // THE regression (LT-081): "…our answer. Bes": cut in the middle of a word, with nothing to say there is more.
  it('ends with a whole word and "…" when it was cut', () => {
    const text = 'Please send your answer. '.repeat(40);
    for (const lines of [1, 2]) {
      const shown = snippetText(text, lines);
      expect(shown).toMatch(/(Please|send|your|answer\.)…$/);
      expect(shown.length).toBeLessThanOrEqual(SNIPPET_CHARS_PER_LINE * lines);
      expect(shown.length).toBeGreaterThan(SNIPPET_CHARS_PER_LINE * lines - 20);
    }
  });

  // Breaks: a list row carries only a start of the body (storage: LIST_BODY_CHARS). If that is no more
  // than two lines need, a cut preview looks like a whole message.
  it('needs less than a row carries', () => {
    expect(SNIPPET_CHARS_PER_LINE * 2).toBeLessThan(LIST_BODY_CHARS);
  });

  // Breaks: Chinese text or a long link shows nothing, or half an emoji.
  it('cuts text without spaces where it stands, never through an emoji', () => {
    expect(previewText('旅行'.repeat(50), 11)).toBe(`${'旅行'.repeat(5)}…`);
    expect(previewText('😀'.repeat(50), 10)).toBe(`${'😀'.repeat(4)}…`);
    expect(previewText(`${' '.repeat(30)}late`, 10)).toBe('');
    expect(previewText('Ten chars!', 10)).toBe('Ten chars!');
  });

  it('leaves a body shorter than the budget alone', () => {
    expect(snippetText('Short one', 2)).toBe('Short one');
  });

  // A thread whose body never downloaded has no cleanBody — an empty preview,
  // not a crash in the middle of rendering the list.
  it('treats a missing body as an empty preview', () => {
    expect(snippetText(null, 2)).toBe('');
    expect(snippetText(undefined, 2)).toBe('');
  });
});

describe('previewText', () => {
  // Breaks: the list, the search results and closed messages show "<!DOCTYPE
  // html>..." for senders who put their HTML in the text part too.
  it.each([
    ['<!DOCTYPE html>\n<html> <head><title>T</title><style>p{}</style></head><body><p>Your order</p><p>is &amp; was</p>', 'Your order is & was'],
    ['View online <table><tr><td>Sale</td><td>today</td></tr></table>', 'View online Sale today'],
    ['<!-- preheader --><div>Hello</div>', 'Hello'],
    ['<!DOCTYPE html><html><head><meta name="viewport" conte', ''], // the list's rows carry only a start
  ])('never shows markup: %s', (stored, shown) => {
    expect(previewText(stored, 100)).toBe(shown);
  });

  // Breaks: ordinary text loses what stands between < and >, above all addresses.
  it.each(['Ann <ann@example.org> wrote', 'a < b and c > d', 'see <https://example.org>', 'if (x <br) y'])('leaves text alone: %s', (stored) => {
    expect(previewText(stored, 100)).toBe(stored);
  });

  // Regression: the preview of a mail that quotes a CDATA section with an open <style> in it ended there.
  it('keeps the words after a CDATA section that somebody writes about', () => {
    const about = 'It has <div><![CDATA[<b><style>p{}</b>]]></div> in it. The deadline is Friday.';
    expect(previewText(about, 100)).toBe('It has <![CDATA[<b><style>p{}</b>]]> in it. The deadline is Friday.');
  });

  // Breaks: one huge message of markup holds the list while it is drawn.
  it('reads only the start of a body made of markup', () => {
    expect(previewText(`<p>start</p>${'<i>x</i>'.repeat(500_000)}<p>end</p>`, 1_000_000)).not.toContain('end');
  });
});
