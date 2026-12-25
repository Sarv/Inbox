import { describe, expect, it } from 'vitest';

import type { BodyStructure } from '../../../src/types/imap';
import {
  cidsReferencedIn,
  fileNamesOfStructure,
  hasUnlistedFile,
  isFilePart,
  listedPartName,
  messagePartName,
  unnamedFilePartsOf,
  type MessagePage,
} from '../../../src/utils/attachment-parts';

// Which parts of a message are files the reader must be offered. A part this
// gets wrong in one direction is an extra chip; in the other it is a document
// that was sent, arrived, and is shown nowhere.

const page = (...cids: string[]): MessagePage => ({ shown: true, cids: new Set(cids) });
/** An HTML page that shows something and refers to no picture. */
const NONE = page();
/** A message without HTML, or whose HTML is blank. */
const NO_PAGE: MessagePage = { shown: false, cids: new Set() };
const part = (over: Record<string, unknown>) => ({ contentDisposition: 'inline', contentType: 'application/pdf', ...over });

describe('isFilePart', () => {
  // Breaks: a PDF Apple Mail placed in the text is neither drawn nor listed.
  it('lists a named inline document', () => {
    expect(isFilePart(part({ filename: 'offer.pdf' }), NONE)).toBe(true);
  });

  // Breaks: a photo dropped into the text of a mail with no HTML reference to it is lost.
  it('lists an inline picture the HTML does not use, with or without a Content-ID', () => {
    expect(isFilePart(part({ filename: 'photo.jpeg', contentType: 'image/jpeg' }), NONE)).toBe(true);
    expect(isFilePart(part({ filename: 'photo.jpeg', contentType: 'image/jpeg', cid: 'p@x' }), page('other@x'))).toBe(true);
  });

  // Breaks: every logo and signature picture becomes a paperclip.
  it('hides a picture the HTML uses, however the id is spelled', () => {
    const used: MessagePage = { shown: true, cids: cidsReferencedIn('<img src="cid:Logo%40Host">') };
    expect(isFilePart(part({ filename: 'logo.png', contentType: 'image/png', cid: 'logo@host' }), used)).toBe(false);
    expect(isFilePart(part({ filename: 'logo.png', contentType: 'application/octet-stream', cid: 'LOGO@host' }), used)).toBe(false);
  });

  // Breaks: Outlook's related pictures, styles and drawing data show up as files.
  it('hides what belongs to the page of a related group', () => {
    for (const [filename, contentType] of [
      ['image001.png', 'image/png'], ['oledata.mso', 'application/x-mso'], ['themedata.thmx', 'application/vnd.ms-officetheme'],
      ['style.css', 'text/css'], ['brand.woff2', 'font/woff2'], ['header.htm', 'application/octet-stream'],
    ]) {
      expect(isFilePart(part({ filename, contentType, related: true, cid: 'a@b' }), NONE), filename).toBe(false);
    }
  });

  // Breaks: a PDF (or a HEIC photo, which Chromium cannot draw) sent inside a
  // related group, as Apple Mail does with HTML mail, is lost again.
  it('lists a related or referenced part the page cannot draw', () => {
    expect(isFilePart(part({ filename: 'offer.pdf', related: true, cid: 'a@b' }), page('a@b'))).toBe(true);
    expect(isFilePart(part({ filename: 'IMG_1.HEIC', contentType: 'image/heic', related: true, cid: 'a@b' }), NONE)).toBe(true);
    expect(isFilePart(part({ filename: 'minutes.docx', contentType: 'application/octet-stream', related: true, cid: 'a@b' }), NONE)).toBe(true);
  });

  // Breaks: a photo sent in a related group with no HTML around it is neither
  // drawn nor listed, and the mail says it holds nothing.
  it('lists the pictures of a message that has no page to draw them', () => {
    const photo = part({ filename: 'photo.jpeg', contentType: 'image/jpeg', related: true, cid: 'p@x' });
    expect(isFilePart(photo, NO_PAGE)).toBe(true);
    expect(isFilePart(photo, NONE)).toBe(false);
  });

  // Breaks: an attachment the sender marked as one is dropped, or a document
  // that came without a name is shown nowhere at all.
  it('lists marked attachments and nameless documents', () => {
    expect(isFilePart(part({ contentDisposition: 'attachment' }), NONE)).toBe(true);
    expect(isFilePart(part({}), NONE)).toBe(true);
    expect(isFilePart(part({ related: true }), NONE)).toBe(true);
    expect(isFilePart({ filename: 'x.bin' }, NONE)).toBe(true);
  });

  // Breaks: every newsletter's nameless pictures and styles become files; or a
  // fax or scan whose picture has no name is lost when there is no page.
  it('takes a nameless picture or style for the page, when there is one', () => {
    for (const contentType of ['image/png', 'text/css', 'text/x-amp-html']) {
      expect(isFilePart(part({ contentType }), NONE), contentType).toBe(false);
      expect(isFilePart(part({ contentType }), NO_PAGE), contentType).toBe(true);
    }
    expect(isFilePart(part({ contentType: 'image/png', contentDisposition: 'attachment', related: true }), NONE)).toBe(false);
  });
});

describe('listedPartName', () => {
  // Breaks: a file without a name is listed as "attachment", which no viewer
  // opens and which names two different files when there are two.
  it('makes a name from the part number and the type, and never invents a type', () => {
    expect(listedPartName({ filename: 'a.pdf', partId: '2' })).toBe('a.pdf');
    expect(listedPartName({ contentType: 'application/pdf', partId: '2.1' })).toBe('Attachment 2.1.pdf');
    expect(listedPartName({ contentType: 'IMAGE/JPEG', partId: null })).toBe('Attachment 1.jpeg');
    expect(listedPartName({ contentType: 'application/octet-stream', partId: '3' })).toBe('Attachment 3');
    expect(listedPartName({ partId: '3' })).toBe('Attachment 3');
  });
});

describe('messagePartName', () => {
  const headers = (name: string, params: Record<string, string>) => new Map([[name, { params }]]) as Map<string, unknown>;

  // Breaks: a file whose name mailparser missed is listed as "attachment", and
  // its download then looks for a name no part has.
  it('falls back to the part headers, decoding encoded words', () => {
    expect(messagePartName({ filename: ' a.pdf ' })).toBe('a.pdf');
    expect(messagePartName({ headers: headers('content-disposition', { filename: '=?UTF-8?B?w6kucGRm?=' }) })).toBe('é.pdf');
    expect(messagePartName({ headers: headers('content-type', { name: 'b.pdf' }) })).toBe('b.pdf');
    expect(messagePartName({ headers: headers('content-type', { filename: 'c.pdf' }) })).toBe('c.pdf');
    expect(messagePartName({ headers: headers('content-type', { name: '  ' }) })).toBe('');
    expect(messagePartName({})).toBe('');
  });
});

describe('cidsReferencedIn', () => {
  // Breaks: a body with a stray % throws and takes the whole attachment list with it.
  it('reads every spelling and survives a bad escape', () => {
    expect([...cidsReferencedIn('<img src=cid:A@x><a style="background:url(cid:b%40x)"><img src="cid:100%">')])
      // The bracket of url(…) could be the id's own, so both readings count.
      .toEqual(['a@x', 'b%40x)', 'b@x)', 'b%40x', 'b@x', '100%']);
    expect(cidsReferencedIn(false).size).toBe(0);
    expect(cidsReferencedIn(undefined).size).toBe(0);
  });

  // Breaks: a picture named photo(1).png is shown in the text and listed again as
  // a file, with a paperclip in the list; or a style's picture is.
  it('reads a Content-ID with round brackets whole', () => {
    const used: MessagePage = { shown: true, cids: cidsReferencedIn('<img src="cid:photo(1).png@shop"><img src=\'cid:scan%20(2)@shop\'><p style="background:url(cid:back@shop)">') };
    for (const cid of ['photo(1).png@shop', 'scan (2)@shop', 'back@shop']) {
      expect(isFilePart(part({ filename: 'photo(1).png', contentType: 'image/png', cid }), used), cid).toBe(false);
    }
    expect(isFilePart(part({ filename: 'photo(3).png', contentType: 'image/png', cid: 'photo(3).png@shop' }), used)).toBe(true);
  });
});

/** A leaf as `convertBodyStructure` hands it over. */
const leaf = (type: string, over: Record<string, unknown> = {}): BodyStructure => {
  const [major, subtype] = type.split('/');
  return { type: major, subtype, params: {}, id: null, disposition: null, ...over } as unknown as BodyStructure;
};
const inline = (filename?: string) => ({ disposition: { type: 'INLINE', params: filename ? { filename } : {} } });
const multipart = (subtype: string, ...parts: BodyStructure[]): BodyStructure =>
  ({ type: 'multipart', subtype, params: {}, disposition: null, parts } as unknown as BodyStructure);

describe('fileNamesOfStructure', () => {
  // Breaks: the paperclip is missing until the body is downloaded, so mail with
  // a file does not show up in a "has attachment" filter.
  it('counts an inline document and an inline picture nothing can refer to', () => {
    expect(fileNamesOfStructure(multipart('mixed',
      leaf('text/html'), leaf('application/pdf', inline('offer.pdf')), leaf('image/jpeg', inline('photo.jpeg')),
    ))).toEqual(['offer.pdf', 'photo.jpeg']);
  });

  // Breaks: every HTML mail with a logo gets a paperclip in the list.
  it('does not count pictures the HTML is taken to draw', () => {
    expect(fileNamesOfStructure(multipart('related',
      leaf('text/html'), leaf('image/png', { id: '<a@x>', ...inline('logo.png') }), leaf('image/png', { id: '<b@x>', params: { name: 'b.png' } }),
    ))).toEqual([]);
    expect(fileNamesOfStructure(multipart('mixed', leaf('text/html'), leaf('image/png', { id: '<a@x>', ...inline('logo.png') })))).toEqual([]);
  });

  // Breaks: a photo sent as inline with an id beside plain text only, where no
  // HTML can be drawing it, is not counted.
  it('counts an inline picture with an id when the message has no HTML', () => {
    expect(fileNamesOfStructure(multipart('mixed', leaf('text/plain'), leaf('image/png', { id: '<a@x>', ...inline('scan.png') })))).toEqual(['scan.png']);
  });

  // Breaks: a named text part that is really the message's own text is counted as a file.
  it('does not count text parts that are joined to the body, but counts attached ones', () => {
    expect(fileNamesOfStructure(multipart('mixed',
      leaf('text/plain', { params: { name: 'body.txt' } }), leaf('text/html', inline('part.html')),
      leaf('text/plain', { disposition: { type: 'attachment', params: { filename: '=?UTF-8?Q?n=C3=B6te.txt?=' } } }),
    ))).toEqual(['nöte.txt']);
  });

  // Breaks: a photo in a related group without HTML has no paperclip, or an
  // attached web page is taken for the message's own and hides it.
  it('counts a related picture when no page of the message can be showing it', () => {
    const photo = leaf('image/jpeg', { id: '<p@x>', ...inline('photo.jpeg') });
    expect(fileNamesOfStructure(multipart('related', leaf('text/plain'), photo))).toEqual(['photo.jpeg']);
    const report = leaf('text/html', { disposition: { type: 'attachment', params: { filename: 'report.html' } } });
    expect(fileNamesOfStructure(multipart('mixed', leaf('text/plain'), report, photo))).toEqual(['report.html', 'photo.jpeg']);
  });

  it('answers nothing for a message with no structure', () => {
    expect(fileNamesOfStructure(undefined)).toEqual([]);
    expect(fileNamesOfStructure({} as BodyStructure)).toEqual([]);
  });
});

describe('hasUnlistedFile', () => {
  // Breaks: mail stored before the rule changed keeps hiding its files, because
  // nothing asks for it to be read again.
  it('finds mail whose inline file was never listed, even when the server omits names', () => {
    expect(hasUnlistedFile(multipart('mixed', leaf('text/html'), leaf('application/pdf', inline('offer.pdf'))), 0)).toBe(true);
    expect(hasUnlistedFile(multipart('mixed', leaf('text/html'), leaf('application/pdf', inline())), 0)).toBe(true);
    expect(hasUnlistedFile(multipart('related', leaf('text/html'), leaf('application/pdf', { id: '<a@x>', params: { name: 'offer.pdf' } })), 0)).toBe(true);
    expect(hasUnlistedFile(multipart('related', leaf('text/plain'), leaf('image/png', { id: '<a@x>' })), 0)).toBe(true);
  });

  // Breaks: a nameless inline PDF beside an ordinary attachment stays lost in old mail.
  it('counts files without a name against what is listed', () => {
    const both = multipart('mixed', leaf('text/plain'), leaf('application/pdf', { disposition: { type: 'attachment', params: { filename: 'a.pdf' } } }), leaf('application/pdf', inline()));
    expect(hasUnlistedFile(both, 1)).toBe(true);
    expect(hasUnlistedFile(both, 2)).toBe(false);
  });

  // Breaks: every newsletter in the mailbox is downloaded again for nothing.
  it('leaves ordinary mail alone', () => {
    expect(hasUnlistedFile(undefined, 0)).toBe(false);
    expect(hasUnlistedFile(multipart('related', leaf('text/html'), leaf('image/png', { id: '<a@x>', ...inline('logo.png') })), 0)).toBe(false);
    expect(hasUnlistedFile(multipart('mixed', leaf('text/plain', inline('body.txt')), leaf('text/html', inline())), 0)).toBe(false);
    expect(hasUnlistedFile(multipart('mixed', leaf('text/plain'), leaf('application/pdf', { disposition: { type: 'attachment', params: { filename: 'a.pdf' } } })), 0)).toBe(false);
    // An invitation shows as a card, not as a file.
    expect(hasUnlistedFile(multipart('mixed', leaf('text/plain'), leaf('text/calendar', inline())), 0)).toBe(false);
    // What is inside an attached message is part of that one file.
    const forwarded = { ...leaf('message/rfc822', { disposition: { type: 'attachment', params: { filename: 'fw.eml' } } }), parts: [leaf('application/pdf', inline('inner.pdf'))] };
    expect(hasUnlistedFile(multipart('mixed', leaf('text/plain'), forwarded), 1)).toBe(false);
  });
});

describe('unnamedFilePartsOf', () => {
  const at = (part: string, node: BodyStructure): BodyStructure => ({ ...node, part });

  // Breaks: with an antivirus scanner on, a file the reader lists without a name
  // is not in the scanner's list, so it can never be opened.
  it('names the parts the reader lists without a name', () => {
    expect([...unnamedFilePartsOf(multipart('mixed',
      at('1', leaf('text/plain')), at('2', leaf('application/pdf', inline())), at('3', leaf('image/jpeg', inline())), at('4', leaf('application/pdf', inline('named.pdf'))),
    ))]).toEqual(['2', '3']);
    expect([...unnamedFilePartsOf(leaf('application/pdf', inline()))]).toEqual(['1']);
  });

  // Breaks: the scanner's panel fills with a newsletter's own pictures, the
  // invitation shown as a card, or the parts of a forwarded message.
  it('leaves out what the reader does not list', () => {
    const forwarded = { ...at('6', leaf('message/rfc822')), parts: [at('6.1', leaf('image/png'))] };
    expect([...unnamedFilePartsOf(multipart('mixed',
      at('1', leaf('text/html')), at('2', leaf('image/png', { id: '<a@x>', ...inline() })), at('3', leaf('text/calendar')),
      at('4', leaf('application/pgp-signature')), at('5', leaf('message/delivery-status')), forwarded,
    ))]).toEqual(['6']);
    expect(unnamedFilePartsOf(undefined).size).toBe(0);
  });
});
