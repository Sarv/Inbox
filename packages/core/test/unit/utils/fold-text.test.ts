import { describe, expect, it } from 'vitest';

import { foldText } from '../../../src/utils/fold-text';

describe('foldText', () => {
  // Breaks: a person whose name has accents is not found by anybody who types it without them (audit CAL-D15).
  it('makes one spelling of a name with and without accents, in any case', () => {
    for (const [one, other] of [
      ['Łukasz Müller', 'LUKASZ MULLER'], ['Zoë Žižek', 'zoe zizek'], ['Zoe\u0308', 'Zoë'], ['Groß', 'GROSS'], ['GROẞ', 'gross'],
      ['Ørsted Æble', 'orsted aeble'], ['Þór Eiðsson', 'thor eidsson'], ['IŞIK', 'işık'], ['İpek', 'ipek'], ['Đặng', 'dang'], ['Ангел Й', 'ангел и'], ['ﬁona', 'Fiona'],
    ]) expect(foldText(one!)).toBe(foldText(other!));
    expect(foldText('Łukasz Müller <L@X.example>')).toBe('lukasz muller <l@x.example>');
    expect(foldText('')).toBe('');
  });

  // Breaks: a search for one Hindi name finds every name with the same consonants.
  it('keeps the vowels of scripts that write them as marks', () => {
    expect(foldText('राम')).not.toBe(foldText('रमा'));
    expect(foldText('김')).not.toBe(foldText('검'));
  });
});
