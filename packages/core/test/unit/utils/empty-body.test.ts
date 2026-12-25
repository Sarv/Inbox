import { describe, expect, it } from 'vitest';

import { bodyFieldsOf, EMPTY_BODY, hasNothingToRead, fileFieldsOf } from '../../../src/utils/empty-body';

describe('hasNothingToRead', () => {
  // Breaks: Outlook's empty paragraph around a lone attachment reads as text,
  // and the reader shows a blank page instead of saying there is none.
  it('sees through white space and zero-width characters', () => {
    expect(hasNothingToRead('')).toBe(true);
    expect(hasNothingToRead(EMPTY_BODY)).toBe(true);
    expect(hasNothingToRead('\u00a0\r\n\u200b\ufeff\u034f\u00ad', '<p>&nbsp;</p>')).toBe(true);
  });

  // Breaks: "This message has no text" is shown over a message that has some.
  it('is false for any visible character, and for HTML that draws something', () => {
    expect(hasNothingToRead('.')).toBe(false);
    for (const html of ['<img src="cid:a">', '<div style="background-image: url(x)">', '<td background="x">', '<hr>']) {
      expect(hasNothingToRead('', html), html).toBe(false);
    }
  });

  // Breaks: a mail whose text part is blank is said to have no text, over a page
  // full of it.
  it('is false when the HTML has words of its own', () => {
    expect(hasNothingToRead(' \r\n', '<div>Hello</div>')).toBe(false);
    expect(hasNothingToRead('', '&#8203;<p>&copy;</p>')).toBe(false);
  });

  // Breaks: Outlook's blank page, which carries a style sheet and a title, is
  // shown as a blank frame.
  it('does not take a style sheet, a title or a comment for words', () => {
    expect(hasNothingToRead('', '<html><head><title>Mail</title><style>p{color:red}</style></head><body><!-- x --><p>&nbsp;</p></body></html>')).toBe(true);
  });

  // Breaks: an empty body stored as '' is fetched again by every download queue
  // for ever, because '' is what "not downloaded yet" looks like.
  it('stores something a length test counts as downloaded', () => {
    expect(EMPTY_BODY.replace(/^ +| +$/g, '').length).toBeGreaterThan(0);
  });
});

describe('bodyFieldsOf', () => {
  // Breaks: a copy of the message in the window keeps an old "no text" over text
  // that has come, or carries the whole source of the mail along.
  it('gives all four fields and nothing else', () => {
    const fetched = { rawBody: 'Hi', cleanBody: 'Hi', contentType: 'text', source: 'Subject: x' };
    expect(bodyFieldsOf(fetched)).toEqual({ rawBody: 'Hi', cleanBody: 'Hi', contentType: 'text', bodyEmpty: false });
    expect(bodyFieldsOf({ ...fetched, bodyEmpty: true }).bodyEmpty).toBe(true);
  });
});

describe('fileFieldsOf', () => {
  // Breaks: a mail without files keeps the paperclip the sync guessed, or a
  // message that says nothing about its files wipes those of the row on screen.
  it('gives the file fields the message brings, "none" included, and nothing else', () => {
    const none = { hasAttachments: false, attachmentCount: 0, attachmentNames: '', attachmentSizes: '[]' };
    expect(fileFieldsOf({ ...none, id: 'a', tags: '|x|' } as never)).toEqual(none);
    expect(fileFieldsOf({ attachmentNames: null, attachmentCount: undefined } as never)).toEqual({ attachmentNames: null });
    expect(fileFieldsOf({})).toEqual({});
  });
});
