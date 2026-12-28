import { describe, expect, it } from 'vitest';

import type { StoredAccount } from '../../../../src/store/types';
import { activeAccountEmail } from '../../../../src/utils/active-account-email';

// Breaks: main learns the mail of the account on screen as somebody else's (the first
// account's, or the profile address from Settings), so senders and replies are counted wrong.
describe('activeAccountEmail', () => {
  const accounts = [{ id: 'a', email: 'asha@first.test' }, { id: 'b', email: ' ben@second.test ' }] as StoredAccount[];
  it.each<[string | null, string]>([['a', 'asha@first.test'], ['b', 'ben@second.test'], [null, ''], ['gone', '']])('for %s is "%s"', (activeAccountId, expected) => {
    expect(activeAccountEmail({ accounts, activeAccountId })).toBe(expected);
  });
  it('is empty before any account is loaded', () => {
    expect(activeAccountEmail({ accounts: undefined as unknown as StoredAccount[], activeAccountId: 'a' })).toBe('');
  });
});
