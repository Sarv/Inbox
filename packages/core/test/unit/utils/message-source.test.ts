import { describe, expect, it } from 'vitest';

import { HEADER_BLOCK_CHARS, looksLikeMessageSource } from '../../../src/utils/message-source';

const SOURCE = [
  'Return-Path: <scan@example.org>',
  'Received: from mx.example.org by mail.example.org;',
  '\tTue, 1 Dec 2026 10:00:00 +0000',
  'From: Scanner <scan@example.org>',
  'To: ann@example.org',
  'Subject: Scan',
  'Date: Tue, 1 Dec 2026 10:00:00 +0000',
  'Content-Type: application/pdf; name="scan.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  'JVBERi0xLjQK',
].join('\r\n');

describe('looksLikeMessageSource', () => {
  // Breaks: a scan stored by an older version keeps showing its headers and base64.
  it('recognises a stored source, whichever line ending it kept', () => {
    expect(looksLikeMessageSource(SOURCE)).toBe(true);
    expect(looksLikeMessageSource(SOURCE.replace(/\r/g, ''))).toBe(true);
  });

  // Breaks: a header block longer than the part that is read is taken for a letter.
  it('recognises a source whose header block is longer than the part it reads', () => {
    const long = SOURCE.replace('To: ann', `X-Long: ${'a'.repeat(HEADER_BLOCK_CHARS)}\r\nTo: ann`);
    expect(looksLikeMessageSource(long)).toBe(false); // cut before the fields that prove it
    const longLater = SOURCE.replace('Content-Transfer-Encoding: base64', `X-Long: ${'a'.repeat(HEADER_BLOCK_CHARS)}`);
    expect(looksLikeMessageSource(longLater)).toBe(true);
  });

  // Breaks: a real message is cleared and downloaded again because it talks about mail.
  it.each([
    ['a letter', 'Hi Ann,\n\nFrom: is a header.\n'],
    ['a forwarded header block', 'From: Bob <bob@example.org>\nDate: today\nSubject: Hi\nTo: Ann\n\nText'],
    ['a letter that quotes a whole source', `Look at this:\n${SOURCE}`],
    ['a letter that quotes a whole source under a label', `Look:\n${SOURCE}`],
    ['a log of system fields only', 'Received: a\nMIME-Version: 1.0\nContent-Type: text/plain\n\nx'],
    ['an empty text', ''],
    ['one blank line', '\n'],
  ])('leaves %s alone', (_name, text) => {
    expect(looksLikeMessageSource(text)).toBe(false);
  });
});
