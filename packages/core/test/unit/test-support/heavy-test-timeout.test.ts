import { describe, expect, it } from 'vitest';

import { CI_SLOWDOWN, heavyTestTimeout } from '../../../src/test-support/heavy-test-timeout';

describe('heavyTestTimeout', () => {
  // Breaks if a heavy test's limit stops scaling with its local time: the nine
  // tests that took 0.6 to 1.6 s locally would time out on CI again.
  it('gives a heavy test its local coverage time times the CI slowdown', () => {
    expect(heavyTestTimeout(1_600)).toBe(1_600 * CI_SLOWDOWN);
    expect(heavyTestTimeout(599.2)).toBe(Math.ceil(599.2 * CI_SLOWDOWN));
  });

  // Breaks if a light test gets less time than vitest would give it anyway.
  it('never goes below vitest\'s 5 s default', () => {
    expect(heavyTestTimeout(1)).toBe(5_000);
    expect(heavyTestTimeout(200)).toBe(5_000);
  });

  // Breaks if a typo (0, a negative, NaN from a bad sum) silently becomes the
  // 5 s floor instead of failing where it was written.
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses %s', (bad) => {
    expect(() => heavyTestTimeout(bad)).toThrow(RangeError);
  });
});
