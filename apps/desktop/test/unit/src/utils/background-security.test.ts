import { describe, expect, it } from 'vitest';

import {
  backgroundSecurityTooltip,
  describeRefusedBackgroundAccounts,
  refusedAccounts,
  refusedAccountsSummary,
  refusedBackgroundAccounts,
  signInRefusalLabel,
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

// The server did not accept the sign-in. Breaks: an account whose password was
// changed elsewhere stops receiving mail and nothing says "Password rejected",
// or one that signs in through the browser is asked for a password.
describe('a refused sign-in', () => {
  const list = [
    { id: 'acct-p', email: 'p@x.com', imapConfig: { authMethod: 'password' } },
    { id: 'acct-g', email: 'g@y.com', imapConfig: { authMethod: 'oauth2', oauthProvider: 'gmail' } },
  ];
  const both = refusedBackgroundAccounts(list, null, { 'acct-p': 'AUTH_REFUSED', 'acct-g': 'AUTH_REFUSED' });
  const [password, browser] = both as [typeof both[number], typeof both[number]];

  it('is "Password rejected" for a password, "Sign in again" for a browser sign-in', () => {
    expect(both).toEqual([
      { id: 'acct-p', email: 'p@x.com', code: 'AUTH_REFUSED' },
      { id: 'acct-g', email: 'g@y.com', code: 'AUTH_REFUSED', provider: 'gmail' },
    ]);
    expect(signInRefusalLabel(password)).toBe('Password rejected');
    expect(signInRefusalLabel(browser)).toBe('Sign in again');
    expect(signInRefusalLabel({ code: 'CERTIFICATE_UNTRUSTED' })).toBeNull();
    expect(signInRefusalLabel(undefined)).toBeNull();
    expect(describeRefusedBackgroundAccounts([password])).toBe("Password rejected for p@x.com: it isn't receiving mail until you enter the current password.");
    expect(describeRefusedBackgroundAccounts([browser])).toBe("Sign in again to g@y.com: the server did not accept its sign-in, so it isn't receiving mail.");
    expect(backgroundSecurityTooltip('AUTH_REFUSED')).toContain('rejected its saved password');
    expect(backgroundSecurityTooltip('AUTH_REFUSED', 'gmail')).not.toContain('password');
  });

  it('says for each of several accounts what is wrong with it', () => {
    const certificate = { id: 'acct-c', email: 'c@z.com', code: 'CERTIFICATE_UNTRUSTED' } as const;
    expect(describeRefusedBackgroundAccounts([password, browser, certificate]))
      .toBe("3 accounts aren't receiving mail: p@x.com (password rejected), g@y.com (sign in again), c@z.com (can't connect securely).");
    expect(refusedAccountsSummary([password])).toBe("Password rejected: an account isn't receiving mail");
    expect(refusedAccountsSummary([password, certificate])).toBe("2 accounts aren't receiving mail");
    expect(refusedAccountsSummary([certificate])).toBe("An account can't connect securely and isn't receiving mail");
  });

  // Breaks: the account on screen reads "Connected" (or nothing) in a list while
  // its banner says the password was rejected; or a healthy one is marked.
  it('marks the account on screen only while its own sign-in stands refused', () => {
    expect([...refusedAccounts(list, 'acct-p', { 'acct-g': 'AUTH_REFUSED' }, true).keys()]).toEqual(['acct-g', 'acct-p']);
    expect([...refusedAccounts(list, 'acct-p', { 'acct-p': 'AUTH_REFUSED' }, false).keys()]).toEqual([]);
    expect(refusedAccounts(list, 'acct-gone', undefined, true).size).toBe(0);
  });
});
