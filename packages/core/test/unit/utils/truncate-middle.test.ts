import { describe, expect, it } from 'vitest';

import { truncateMiddle } from '../../../src/utils/truncate-middle';

/**
 * The one "cut the middle out" helper, shared by the AI thread excerpts and the
 * external-link warning. What breaks if this file fails: a long address in the
 * warning loses its host (the start) or its last segment (the end), or grows
 * past the dialog's limit; or the AI excerpts change shape under the prompts.
 */
describe('truncateMiddle', () => {
  // Breaks: short text is altered.
  it('returns text at or under the limit unchanged', () => {
    expect(truncateMiddle('abc', 3)).toBe('abc');
    expect(truncateMiddle('', 0)).toBe('');
  });

  // Breaks: the AI excerpts' default marker or their whitespace trimming changes.
  it('keeps the head and the tail around the default marker, trimming the cut', () => {
    const out = truncateMiddle(`${'a'.repeat(10)}   ${'b'.repeat(10)}`, 15);
    expect(out).toBe(`aaaaa […] bbbbb`);
    expect(out.length).toBeLessThanOrEqual(15);
  });

  // Breaks: a long URL in the link warning is not bounded, or loses either end.
  it('bounds a long URL with a one-character marker, keeping both ends', () => {
    const url = `https://evil.example/${'x'.repeat(500)}/last-segment`;
    const out = truncateMiddle(url, 200, '…');
    expect(out).toHaveLength(200);
    expect(out.startsWith('https://evil.example/')).toBe(true);
    expect(out.endsWith('/last-segment')).toBe(true);
    expect(out).toContain('…');
  });

  // Breaks: a limit smaller than the marker yields nothing usable.
  it('keeps at least one character on each side when the limit is tiny', () => {
    expect(truncateMiddle('abcdefghij', 1, '…')).toBe('a…j');
  });
});
