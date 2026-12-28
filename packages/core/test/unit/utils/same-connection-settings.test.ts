import { describe, expect, it } from 'vitest';

import { sameConnectionSettings } from '../../../src/utils/connection-security';

const SAVED = { host: 'imap.test.local', port: 993, security: 'ssl', username: 'me@test.local' };

// Decides whether settings typed into the account form are a change that has to
// be tried out before it replaces a working connection.
describe('sameConnectionSettings', () => {
  // Breaks: an unchanged account is taken for a changed one (a needless extra
  // sign-in at every Reconnect), because its settings are only written differently.
  it('reads the same settings as the same, however they are written', () => {
    expect(sameConnectionSettings(SAVED, { ...SAVED })).toBe(true);
    expect(sameConnectionSettings(SAVED, { ...SAVED, host: ' IMAP.test.local ', port: '993', username: 'Me@Test.local' })).toBe(true);
    // An account from before the security choice carries only `secure`.
    expect(sameConnectionSettings(SAVED, { host: SAVED.host, port: 993, secure: true, username: SAVED.username })).toBe(true);
    expect(sameConnectionSettings(SAVED, { ...SAVED, authMethod: 'password' })).toBe(true);
    // A password is no part of it: a saved config carries none.
    expect(sameConnectionSettings(SAVED, { ...SAVED, password: 'typed' } as never)).toBe(true);
  });

  // Breaks: a wrong port or security setting replaces the working connection.
  it.each([
    ['host', { host: 'other.test.local' }],
    ['port', { port: 143 }],
    ['security', { security: 'starttls' }],
    ['legacy security', { security: undefined, secure: false }],
    ['user', { username: 'you@test.local' }],
    ['sign-in method', { authMethod: 'oauth2' }],
  ])('tells a changed %s', (_what, change) => {
    expect(sameConnectionSettings(SAVED, { ...SAVED, ...change })).toBe(false);
  });

  // Nothing on record is not "the same as before".
  it('is never the same as nothing', () => {
    expect(sameConnectionSettings(null, SAVED)).toBe(false);
    expect(sameConnectionSettings(SAVED, undefined)).toBe(false);
    expect(sameConnectionSettings(null, null)).toBe(false);
    expect(sameConnectionSettings({ host: 1 }, { host: 'x' })).toBe(false);
  });
});
