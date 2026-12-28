import { describe, expect, it } from 'vitest';

import { restoreRows } from '../../../../src/utils/restore-rows';

const rows = (ids: string) => [...ids].map((id) => ({ id }));
const text = (list: Array<{ id: string }>) => list.map((row) => row.id).join('');

describe('restoreRows', () => {
  // Breaks: a row an action failed for comes back at the end of the list, or
  // twice, or takes the place of mail that arrived meanwhile.
  it.each([
    ['between its neighbours', 'abd', 'abcd', 'c', 'abcd'],
    ['at the top', 'bc', 'abc', 'a', 'abc'],
    ['at the end', 'ab', 'abc', 'c', 'abc'],
    ['several, in their order', 'ad', 'abcd', 'bc', 'abcd'],
    ['after the row before it when those below are gone', 'xa', 'abc', 'b', 'xab'],
    ['where it was when no neighbour is left', 'xyz', 'ab', 'b', 'xbyz'],
    ['at the end of a shorter list', '', 'abc', 'c', 'c'],
    ['only what is named', 'a', 'abc', 'c', 'ac'],
  ])('puts a row back %s', (_where, now, before, ids, after) => {
    expect(text(restoreRows(rows(now), rows(before), new Set(ids)))).toBe(after);
  });

  // Breaks: every refresh draws the list again, or an updated row turns old.
  it('leaves what is there alone', () => {
    const now = rows('ab');
    expect(restoreRows(now, rows('ab'), new Set('ab'))).toBe(now);
  });
});
