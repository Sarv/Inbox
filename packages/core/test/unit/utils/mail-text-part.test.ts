import { describe, expect, it, vi } from 'vitest';

import { mailTextPart } from '../../../src/utils/html-text';
import { MAX_HTML_PARSE_BYTES } from '../../../src/utils/mail-parse';

// What a person reads whose mail program shows the text part of a mail we sent.

const LINES = '<p style="margin: 0 0 10px 0;">Hello Neha,</p><p>the offer is ready</p><p>Asha<br>Acme</p>';

describe('mailTextPart', () => {
  // Breaks: "Hello Nehathe offer is readyAsha", every line glued to the next.
  it('keeps every line apart', () => {
    expect(mailTextPart(LINES)).toBe('Hello Neha,\n\nthe offer is ready\n\nAsha\nAcme');
  });

  // Breaks (W-6): the one empty line the user typed stands as three in the text of the mail,
  // or is gone. As a composer writes it with a `<br>`, and as others leave it.
  it.each([
    [1, '<p></p>'], [1, '<p><br></p>'], [1, '<p style="margin: 0 0 10px 0;"><br></p>'], [1, '\n<p>&nbsp;</p>\n'],
    [2, '<p><br></p><p><br></p>'], [2, '<p><br><br></p>'], [3, '<p></p>\n<p></p><!-- x --><p></p>'],
  ])('writes %i empty lines for %s', (lines, blank) => {
    expect(mailTextPart(`<p>first</p>${blank}<p>third</p>`)).toBe(`first${'\n'.repeat(lines + 1)}third`);
  });

  // Breaks: an empty line before the signature, a list or a table is gone, or grows.
  it('keeps an empty line before anything that is no paragraph', () => {
    expect(mailTextPart('<div>a</div><p><br></p><div>b</div>')).toBe('a\n\nb');
    expect(mailTextPart('<div>a</div><p><br></p><p><br></p><div>b</div>')).toBe('a\n\nb');
    expect(mailTextPart('<p>a</p><p><br></p><div>b</div>')).toBe('a\n\nb');
    expect(mailTextPart('<p>a</p><p><br></p><ul><li>b</li></ul>')).toBe('a\n\n * b');
    expect(mailTextPart('<ul><li>b</li></ul><p><br></p><p>c</p>')).toBe('* b\n\nc');
    expect(mailTextPart('<p><br></p><p>a</p><p><br></p>')).toBe('a');
    // A picture is no empty line, and has no words here.
    expect(mailTextPart('<p>a<br>b</p><p><b>c</b></p><p>d</p>')).toBe('a\nb\n\nc\n\nd');
  });

  // Breaks: the empty cell of a price list, or an empty list item, tears its row apart.
  it('adds no line for an empty paragraph in a cell or a list item', () => {
    expect(mailTextPart('<table><tr><td><p>a</p></td><td><p><br></p></td><td><p>c</p></td></tr></table>')).toBe('a\t\tc');
    expect(mailTextPart('<table><tr><td><p>a</p><p><br></p><p>b</p></td><td>c</td></tr></table>')).toBe('a\n\nb\tc');
    expect(mailTextPart('<ul><li><p>one</p></li><li><p><br></p></li><li><p>two</p></li></ul>')).toBe('* one\n * \n * two');
  });

  // Breaks: list items without marks, or with several empty lines between them.
  it('writes list items one under the other, with their marks', () => {
    const list = '<ul><li><p>one</p></li><li><p>two</p></li></ul><ol><li><p>first</p></li><li><p>second</p></li></ol>';
    expect(mailTextPart(list)).toBe('* one\n * two\n\n 1. first\n 2. second');
  });

  // Breaks: a price list written in the mail reads "ItemPriceChair120", or puts every
  // cell on a line of its own with a line that is only a tab before it (LT-066).
  // The first as the editor writes it, a paragraph in every cell.
  it.each([
    ['a paragraph', (words: string) => `<p style="margin: 0px;">${words}</p>`],
    ['a div', (words: string) => `<div>${words}</div>`],
    ['nothing', (words: string) => words],
  ])('keeps the rows and columns of a table with %s in its cells', (_name, cell) => {
    const row = (tag: string, cells: string[]) => `<tr>${cells.map((words) => `<${tag}>${words}</${tag}>`).join('')}</tr>`;
    const table = `<table border="1"><tbody>${row('th', [cell('Item'), cell('Price')])}${row('td', [cell('Chair'), cell('120')])}${row('td', [cell(''), cell('5')])}</tbody></table>`;
    expect(mailTextPart(`<p>Our prices</p>${table}<p>Asha</p>`)).toBe('Our prices\n\nItem\tPrice\nChair\t120\n\t5\n\nAsha');
  });

  // Breaks: two lines in one cell run into one word.
  it.each([
    '<p>120</p><p>each</p>', '<div>120</div><div>each</div>', '120<br>each', '120<p>each</p>', '<p>120</p>each',
    '\n<div>\n<p>120</p><!-- x -->\n<p>each</p>\n</div>\n', '<div><div>120</div>each</div>',
  ])('keeps the lines of the cell %s', (cell) => {
    expect(mailTextPart(`<table><tr><td>Chair</td><td>${cell}</td><td>new</td></tr></table>`)).toBe('Chair\t120\neach\tnew');
  });

  // Breaks: answering a hostile mail stops the window while a billion columns are laid out.
  it('is not held up by a table in the quoted message that claims a billion columns', () => {
    const hostile = '<table border="1"><tbody><tr><td colspan="1000000000">a</td><td>b</td></tr></tbody></table>';
    expect(mailTextPart(`<p>Hi</p><blockquote>${hostile}</blockquote>`)).toBe('Hi\n\n> a\tb');
  });

  // Breaks: answering a hostile mail with one endless cell stops the window: looking for
  // the edges of the cell from every line in it costs the square of its length.
  it('reads a cell of very many lines once', () => {
    let steps = 0;
    const indexOf = vi.spyOn(Array.prototype, 'indexOf').mockImplementation(function (this: unknown[], wanted: unknown) {
      steps += this.length;
      for (let at = 0; at < this.length; at += 1) if (this[at] === wanted) return at;
      return -1;
    });
    try {
      const text = mailTextPart(`<table><tr><td>${'<p>a</p>'.repeat(20_000)}</td></tr></table>`);
      expect(text.split('\n')).toHaveLength(20_000);
    } finally {
      indexOf.mockRestore();
    }
    expect(steps).toBeLessThan(20_000 * 100);
  });

  // Breaks: the reader of the text part has a link's words and no address, or the address twice.
  it('names where a link leads, once', () => {
    expect(mailTextPart('<p><a href="https://a.example/x">the offer</a></p>')).toBe('the offer [https://a.example/x]');
    expect(mailTextPart('<p><a href="https://a.example/x">https://a.example/x</a></p>')).toBe('https://a.example/x');
  });

  // Breaks: the quoted message cannot be told from the answer, or shouts its headings.
  it('marks a quoted message and leaves its words as they were', () => {
    const text = mailTextPart(`${LINES}<blockquote><p><strong>From:</strong> Priya &lt;priya@x.example&gt;</p><div><h1>Quarterly plan</h1></div></blockquote>`);
    expect(text).toContain('> From: Priya <priya@x.example>');
    expect(text).toContain('> Quarterly plan');
  });

  // Breaks (LT-005): everyone who reads the text part of an answer to an ordinary HTML
  // mail gets their own words back and nothing of the answer. The converter reads
  // only the <body> it finds, and here that is the one inside the quote.
  it('has the answer and the signature above a quoted whole page, and nothing of its frame', () => {
    const page = '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>Shop news</title><style>p{color:red}</style></head>\n<body bgcolor="#fff"><p>Winter sale</p><p>All chairs</p></body>\n</html>';
    const text = mailTextPart(`${LINES}<br><div>Regards</div>\n<blockquote>\n<p><strong>Priya wrote:</strong></p>\n<div>${page}</div>\n</blockquote>`);
    expect(text).toBe('Hello Neha,\n\nthe offer is ready\n\nAsha\nAcme\n\n\nRegards\n\n> Priya wrote:\n> \n> Winter sale\n> \n> All chairs');
  });

  // Breaks: the title of the quoted page, which nobody sees, is a line of the mail.
  it('leaves out the title of a quoted page that has no body tag', () => {
    expect(mailTextPart('<p>Hi</p><blockquote><html><head><title>Shop news</title></head><p>Winter sale</p></html></blockquote>')).toBe('Hi\n\n> Winter sale');
  });

  // Breaks: one photo in the text pushes the signature and the quote out of the text part.
  it('does not lose what stands after a large picture', () => {
    const bytes = 'A'.repeat(MAX_HTML_PARSE_BYTES);
    expect(mailTextPart(`<p>Before</p><img src="data:image/png;base64,${bytes}"><img src='data:image/png;base64,${bytes}'><p>After</p>`)).toBe('Before\n\nAfter');
  });

  // Breaks: a message of nothing but a picture, or an empty note, fails to send.
  it('answers nothing for nothing', () => {
    expect(mailTextPart('')).toBe('');
    expect(mailTextPart(undefined as unknown as string)).toBe('');
    expect(mailTextPart('<p></p>')).toBe('');
  });
});
