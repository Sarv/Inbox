import { describe, expect, it } from 'vitest';

import { flatReading } from '../../../src/utils/flat-reading';

/**
 * The reading of a mail of which nobody can be sure what its tags are. Breaks: words or a link that a browser shows are
 * taken for a comment, a value or a style sheet, and are in none of the texts the app checks.
 */
describe('flatReading', () => {
  it.each([
    ['words in a comment', 'a<!-- b -->c', 'a  b -->c'],
    ['words in a section', 'a<![cdata[ b ]]>c', 'a  b ]]>c'],
    ['tags as they are written, in a section', '<![CDATA[<b x>]]><b y>', ' &lt;b x>]]>'],
    ['tags as they are written, in a section never closed', '<b x><![CDATA[<b y>', ' &lt;b y>'],
    ['words in a style sheet and a title', '<style>a</style><title>b</title>', 'ab'],
    ['words in a value, behind its first >', '<b title="x>y">z</b>', 'y">z'],
    ['words in a <template>', '<template>a</template>', 'a'],
    ['a line for each block', '<P>a</P><td>b', '<br>a<br><br>b'],
    ['a < that begins no tag', 'a < b', 'a &lt; b'],
    ['a tag never closed', 'a<b c', 'a'],
    ['an end tag that is none', 'a</ b>c</1>d', 'acd'],
    ['tags as they are written, in a text field', '<textarea><b x></textarea><b y>', '&lt;b x>'],
    ['the end of a text field with more in its name', '<textarea></textarea<b x></textarea>', '&lt;/textarea&lt;b x>'],
    ['tags as they are written, to the end of the page', '<plaintext><b x></plaintext>', '&lt;b x>&lt;/plaintext>'],
    ['the end of a reading, which is no words', 'a<!--"\'--><!--]]>-->b', 'ab'],
  ])('reads %s', (_what, html, read) => {
    expect(flatReading(html)).toBe(read);
  });

  it.each([
    ['in quotes', '<a href="/x y">a</a>', '<a href="/x y">a</a>'],
    ['in single quotes, with others in it', `<a href='/"x'>a</a>`, '<a href="/&quot;x">a</a>'],
    ['without quotes', '<a class=b href = /x>a</a>', '<a href="/x">a</a>'],
    ['behind a value with a > in it', '<a title=">" href=/x>a</a>', '<a href="/x">" href=/x>a</a>'],
    ['of a drawing', '<a xlink:href="/x">a</a>', '<a href="/x">a</a>'],
    ['of a map', '<area/href=/x>', '<a href="/x"></a>'],
    ['without a value', '<a href>a</a>', '<a href="">a</a>'],
    ['behind signs that are no attribute', '<a / ="b" href=/x>a</a>', '<a href="/x">a</a>'],
    // The rest of both is the same, and is looked through once. The text of the link stands behind the last.
    ['behind two that begin in one another', '<a b=" ><a " c href=/x>a</a>', '<a href="/x">a</a>'],
    ['of a drawing, but the one of the page before it', '<a xlink:href="/x" href="/y">a</a>', '<a href="/y">a</a>'],
    ['that never ends', '<a href="/x', '<a href="/x">'],
    // A browser is in a tag there, or in words that end with the same >.
    ['but not in the value of another tag', '<b title="<a href=/x>a</a>', 'a</a>'],
  ])('reads the address of a link %s', (_what, html, read) => {
    expect(flatReading(html)).toBe(read);
  });

  it('reads no link where there is none', () => {
    expect(flatReading('<a name="x">a</a><abbr href="/x">b</abbr>')).toBe('a</a>b');
  });
});
