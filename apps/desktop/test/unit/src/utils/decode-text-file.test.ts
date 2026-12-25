import { describe, expect, it } from 'vitest';

import { decodeTextFile } from '../../../../src/utils/decode-text-file';

const bytes = (...values: number[]) => new Uint8Array(values).buffer;
const utf8 = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

describe('decodeTextFile', () => {
  // Breaks: an ordinary UTF-8 file shows wrong signs, or its byte order mark.
  it('reads UTF-8, with or without a byte order mark', () => {
    expect(decodeTextFile(utf8('Grüße, 日本 – ok'))).toBe('Grüße, 日本 – ok');
    expect(decodeTextFile(utf8('\ufeffname;ort'))).toBe('name;ort');
    expect(decodeTextFile(bytes())).toBe('');
  });

  // Breaks: a text file written by an older Windows program shows a replacement sign for every umlaut, dash and euro.
  it('reads a file that is not UTF-8 as windows-1252', () => {
    expect(decodeTextFile(bytes(0x47, 0x72, 0xfc, 0xdf, 0x65, 0x20, 0x96, 0x20, 0x80, 0x35))).toBe('Grüße – €5');
  });

  // Breaks: a file saved as "Unicode" in Windows Notepad shows as letters with gaps.
  it('reads UTF-16 by its byte order mark', () => {
    expect(decodeTextFile(bytes(0xff, 0xfe, 0x48, 0x00, 0xfc, 0x00))).toBe('Hü');
    expect(decodeTextFile(bytes(0xfe, 0xff, 0x00, 0x48, 0x00, 0xfc))).toBe('Hü');
  });

  // Breaks: a large UTF-8 file, shown up to the size limit, is read as windows-1252 from top to bottom
  // because the limit cut its last character in two.
  it('still reads UTF-8 that was cut inside a character', () => {
    const cut = utf8('Grüße ü').slice(0, -1);
    expect(decodeTextFile(cut, true)).toBe('Grüße ');
    expect(decodeTextFile(cut)).not.toBe('Grüße ');
  });
});
