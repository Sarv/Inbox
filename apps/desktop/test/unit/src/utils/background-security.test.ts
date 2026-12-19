import { describe, expect, it } from 'vitest';

import {
  backgroundSecurityTooltip,
  describeRefusedBackgroundAccounts,
  refusedBackgroundAccounts,
} from '../../../../src/utils/background-security';

/**
 * Which background accounts are shown as unable to connect securely (CASA M-5
 * / 4.1.2), and what is said about them — the rules the account switcher and
 * BackgroundSecurityBanner share. What breaks if this goes red: the account on
 * screen is marked twice (its own banner already speaks), a removed account
 * keeps a mark, or the wording sends the user to the wrong setting.
 */

const accounts = [
  { id: 'acct-a', email: 'a@x.com' },
  { id: 'acct-b', email: 'b@y.com' },
  { id: 'acct-c', email: 'c@z.com' },
];

describe('refusedBackgroundAccounts', () => {
  // Breaks: the account on screen is marked as well as bannered, or a mark
  // left for a removed account is shown.
  it('lists marked accounts that exist and are not on screen, in list order', () => {
    const marks = { 'acct-c': 'CERTIFICATE_UNTRUSTED', 'acct-a': 'PLAINTEXT_NOT_ALLOWED', 'acct-gone': 'STARTTLS_UNAVAILABLE' } as const;
    expect(refusedBackgroundAccounts(accounts, 'acct-a', marks)).toEqual([{ id: 'acct-c', email: 'c@z.com', code: 'CERTIFICATE_UNTRUSTED' }]);
    expect(refusedBackgroundAccounts(accounts, null, marks).map((a) => a.id)).toEqual(['acct-a', 'acct-c']);
  });

  it('lists nothing without marks', () => {
    expect(refusedBackgroundAccounts(accounts, 'acct-a', undefined)).toEqual([]);
    expect(refusedBackgroundAccounts(accounts, 'acct-a', {})).toEqual([]);
  });
});

describe('what is said', () => {
  // Breaks: a refused None reads as a server problem, or a certificate
  // problem as "would not encrypt" — the user changes the wrong setting.
  it('names the account and the reason for each kind of refusal', () => {
    expect(describeRefusedBackgroundAccounts([{ id: 'acct-b', email: 'b@y.com', code: 'PLAINTEXT_NOT_ALLOWED' }]))
      .toBe("b@y.com isn't receiving mail: it is set to connect without encryption.");
    expect(describeRefusedBackgroundAccounts([{ id: 'acct-b', email: 'b@y.com', code: 'STARTTLS_UNAVAILABLE' }]))
      .toBe("b@y.com isn't receiving mail: its mail server would not use encryption.");
    expect(describeRefusedBackgroundAccounts([{ id: 'acct-b', email: 'b@y.com', code: 'CERTIFICATE_UNTRUSTED' }]))
      .toBe("b@y.com isn't receiving mail: its mail server's certificate is not trusted.");
  });

  it('names every account when there are several', () => {
    expect(describeRefusedBackgroundAccounts([
      { id: 'acct-b', email: 'b@y.com', code: 'PLAINTEXT_NOT_ALLOWED' },
      { id: 'acct-c', email: 'c@z.com', code: 'CERTIFICATE_UNTRUSTED' },
    ])).toBe("2 accounts aren't receiving mail because they can't connect securely: b@y.com, c@z.com.");
  });

  // Breaks: the switcher's mark says nothing a user can act on.
  it('tells the switcher tooltip where to fix it', () => {
    expect(backgroundSecurityTooltip('PLAINTEXT_NOT_ALLOWED'))
      .toBe('Not receiving mail: it is set to connect without encryption. Open Settings → Accounts to change how it connects.');
  });
});
