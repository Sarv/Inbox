import { describe, expect, it } from 'vitest';

import { holdsDamage, isDamagedCopy } from '../../../src/utils/damaged-text';

/** What the server did: one byte per UTF-16 unit, then read as text again. */
const cut = (text: string) => new TextDecoder().decode(Uint8Array.from({ length: text.length }, (_, i) => text.charCodeAt(i) & 0xff));

// Breaks: a name stored damaged is not recognised, so it stays on screen for
// ever; or a good name is taken for a damaged one and replaced.
describe('header text damaged by a one-byte cut', () => {
  it.each(['Łukasz Nowak', 'Shop 🎉 News', 'Season’s Club', 'Čapek', 'प्रिया राव', 'ETGovernment – The Times'])('recognises %s', (original) => {
    expect(isDamagedCopy(cut(original), original)).toBe(true);
    expect(isDamagedCopy(original, original)).toBe(false);
  });

  it('sees damage that needs no original to compare with', () => {
    expect(holdsDamage('Season\u0019s Club')).toBe(true);
    expect(holdsDamage('<\uFFFD News')).toBe(true);
    for (const fine of ['Łukasz Nowak', 'Zoë O\u2019Neill 🎉', '', null, undefined]) expect(holdsDamage(fine)).toBe(false);
  });

  it('leaves another name, and one the cut could not hurt, alone', () => {
    expect(isDamagedCopy('Priya', 'Priya 🎉')).toBe(false);
    expect(isDamagedCopy('Zoe', 'Zoë')).toBe(false);
    expect(isDamagedCopy('', '’')).toBe(false);
    expect(isDamagedCopy('\u0019', '’')).toBe(false);
  });
});
