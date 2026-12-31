import { describe, it, expect } from 'vitest';

import { collapseExcessBlankSpace, convertToEmailHtml, htmlLooksDesigned } from '../../../../src/utils/email-html';

describe('htmlLooksDesigned', () => {
  it('flags structural template markers', () => {
    expect(htmlLooksDesigned('<style>.x{}</style><p>hi</p>')).toBe(true);
    expect(htmlLooksDesigned('<table role="presentation"><tr><td>x</td></tr></table>')).toBe(true);
    expect(htmlLooksDesigned('<td bgcolor="#fff">x</td>')).toBe(true);
    expect(htmlLooksDesigned('<table></table><table></table>')).toBe(true);
    expect(htmlLooksDesigned('<img src="logo.png">')).toBe(true);
  });

  it('flags an INLINE-styled CTA button (the task-tracker notification shape)', () => {
    const html = `<a href="https://x" style="background:#6c5ce7;color:#fff;padding:12px 20px;border-radius:6px">View work item</a>`;
    expect(htmlLooksDesigned(html)).toBe(true);
  });

  it('flags a template with several inline style= attributes', () => {
    const html = `<div style="a"><p style="b">x</p><blockquote style="c">y</blockquote><hr style="d"></div>`;
    expect(htmlLooksDesigned(html)).toBe(true);
  });

  it('does NOT flag a plain hand-written reply', () => {
    expect(htmlLooksDesigned('<div><p>Sure, sounds good. Talk tomorrow.</p></div>')).toBe(false);
  });

  it('does NOT flag AI-extracted markdown (so its tables still get border help)', () => {
    // Plain HTML, no inline styles / images / <style> — must stay "not designed"
    // so the bubble applies styledTables to give the markdown table borders.
    const html = `<p>Here is the summary:</p><table><tr><td>A</td><td>B</td></tr></table>`;
    expect(htmlLooksDesigned(html)).toBe(false);
  });

  it('handles empty/nullish input', () => {
    expect(htmlLooksDesigned('')).toBe(false);
    expect(htmlLooksDesigned(null)).toBe(false);
    expect(htmlLooksDesigned(undefined)).toBe(false);
  });
});

describe('collapseExcessBlankSpace', () => {
  it('collapses a wall of empty paragraphs into ONE blank line', () => {
    const html = '<p>Hi</p><p></p><p></p><p>&nbsp;</p><p><br></p><p>Bye</p>';
    expect(collapseExcessBlankSpace(html)).toBe('<p>Hi</p><br><p>Bye</p>');
  });

  it('collapses stacked <br> padding down to a paragraph break', () => {
    expect(collapseExcessBlankSpace('a<br><br><br><br><br>b')).toBe('a<br><br>b');
  });

  it('leaves a single deliberate <br><br> alone', () => {
    expect(collapseExcessBlankSpace('a<br><br>b')).toBe('a<br><br>b');
  });

  it('leaves real content untouched', () => {
    const html = '<div>line one</div><div>line two</div>';
    expect(collapseExcessBlankSpace(html)).toBe(html);
  });

  it('never removes a STYLED empty block — that is a template spacer', () => {
    const html = '<div style="height:24px"></div><div style="height:24px"></div>';
    expect(collapseExcessBlankSpace(html)).toBe(html);
  });

  // Breaks: a comment the sender wrote becomes a line break, which ends a drawing it stands in: the list view then
  // shows words that no check of the mail has seen.
  it('takes no comment of the mail for one of its own marks', () => {
    expect(collapseExcessBlankSpace('<svg><!--sarv-blank--><g></g></svg><p></p>x')).toBe('<svg><!----><g></g></svg><br>x');
  });

  it('handles empty input', () => {
    expect(collapseExcessBlankSpace('')).toBe('');
  });
});

describe('convertToEmailHtml', () => {
  // Breaks (W-6): the empty line the user typed is gone in the mail its reader sees,
  // because a paragraph with nothing in it takes no room there.
  it('gives an empty line its height, wherever the editor writes one', () => {
    const line = '<p style="margin: 0 0 10px 0;">';
    expect(convertToEmailHtml('<p>a</p><p></p><p>b</p>')).toBe(`${line}a</p>${line}<br></p>${line}b</p>`);
    expect(convertToEmailHtml('<p style="text-align: center"></p>')).toBe('<p style="text-align: center"><br></p>');
    // One that has its height already gets no second one.
    expect(convertToEmailHtml('<p><br></p>')).toBe(`${line}<br></p>`);
    expect(convertToEmailHtml('<p>&nbsp;</p>')).toBe(`${line}&nbsp;</p>`);
  });
});
