import { describe, expect, it } from 'vitest';

import { withoutLoneDelimiter } from '../../../../../src/components/email-detail/lone-delimiter';

/** The mark that begins a signature, left alone at the end of a mail without one. */
describe('withoutLoneDelimiter', () => {
  // THE regression (R-33): a stray "--" under the text.
  it.each([
    ['text', 'See you there.\n\n--', false, 'See you there.\n\n'],
    ['text, as the standard writes it', 'See you there.\r\n-- \r\n\r\n', false, 'See you there.\r\n'],
    ['HTML', '<div>See you there.</div><div>-- <br></div>', true, '<div>See you there.</div><div><br></div>'],
    ['HTML with empty markup behind it', '<p>Hi</p><p><span>--&nbsp;</span></p><div><br></div>\n</body></html>', true, '<p>Hi</p><p><span></span></p><div><br></div>\n</body></html>'],
    ['HTML, after a line break', '<div>See you there.<br>--</div>', true, '<div>See you there.<br></div>'],
    ['HTML, after a rule', '<p>Hi</p><hr>--', true, '<p>Hi</p><hr>'],
    ['HTML, after a block that is closed', '<p>Hi</p>\n--', true, '<p>Hi</p>'],
    ['HTML whose whole text is in a layout table', '<table><tr><td><p>Hi</p><div><b>--</b></div></td></tr></table>', true, '<table><tr><td><p>Hi</p><div><b></b></div></td></tr></table>'],
  ])('takes it off: %s', (_what, body, isHtml, left) => {
    // What draws nothing (blanks, empty tags) may stay behind.
    const bare = (value: string) => value.replace(/&nbsp;|\s/g, '');
    expect(bare(withoutLoneDelimiter(body, isHtml))).toBe(bare(left));
  });

  // Breaks: words of the sender, or a signature, disappear.
  it.each([
    ['a signature follows', 'Hi\n-- \nAnn', false], ['a picture follows', '<p>Hi</p>--<img src="x">', true], ['dashes that end a sentence', 'wait --', false],
    ['a longer line', 'Hi\n----', false], ['a command', '<p>git checkout --</p>', true], ['a comment', '<p>Hi</p><!-- x -->', true],
    ['nothing else in the mail', '--', false], ['nothing else in the HTML mail', '<div>--</div>', true], ['nothing at all', '', true], ['an address', '<a@b.example>\n>', false],
  ])('leaves the mail as it is: %s', (_what, body, isHtml) => {
    expect(withoutLoneDelimiter(body, isHtml)).toBe(body);
  });

  // THE regression: an invoice whose last value is "--" lost it, and "Total: --" read "Total:".
  it.each([
    ['the last cell of a table', '<table><tr><td>Discount</td><td>--</td></tr></table>'], ['a cell written over lines', '<table><tr><th>Discount</th><td>\n  --\n</td></tr></table>'],
    ['a cell with a paragraph in it', '<table><tr><td>Discount</td><td class="v"><p><span>--</span></p></td></tr></table>'], ['a list item', '<ul><li>Ann</li><li>--</li></ul>'],
    ['bold in a line', '<p>Total: <b>--</b></p>'], ['a line broken in the source only', '<p>Total:\n--</p>'], ['behind bold', '<p><b>Total</b> --</p>'],
    ['behind a picture', '<p>Hi</p><p><img src="x">--</p>'], ['behind a ">" of the text', '<p>5 > --</p>'],
  ])('leaves a "--" that says something: %s', (_what, body) => {
    expect(withoutLoneDelimiter(body, true)).toBe(body);
  });

  // Breaks: a hostile mail that is one long row of blanks or tags holds the window.
  it('looks at the end only', () => {
    const body = `<p>Hi</p><div>--</div>${'<br>'.repeat(200_000)}`;
    expect(withoutLoneDelimiter(body, true)).toBe(body);
    const before = `<p>Hi</p>${'<b>'.repeat(200_000)}--`;
    expect(withoutLoneDelimiter(before, true)).toBe(before);
  });
});
