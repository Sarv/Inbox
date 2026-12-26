import type { IMAPConfig } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// How long the app waits before sending a refused sign-in again. What breaks if
// this file fails: an account whose password was changed elsewhere sends the old
// one every two minutes, and the server locks the mailbox (or bans the user's
// address, which takes their other accounts down too); or, the other way round, a
// new password is held back and mail stays stopped after the user fixed it.

const h = vi.hoisted(() => ({ getAccount: vi.fn() }));
vi.mock('../../../../electron/services/oauth-token-store', () => ({ getAccount: h.getAccount }));

import { createSignInHold, SIGN_IN_HOLD_BASE_MS, SIGN_IN_HOLD_CAP_MS, signInOf } from '../../../../electron/services/sign-in-hold';

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('createSignInHold', () => {
  // Breaks: a refused password is tried again a few times an hour, for ever.
  it('waits longer after each refusal of the same sign-in, up to a cap', () => {
    const hold = createSignInHold();
    let now = 0;
    const waits: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      waits.push(hold.refused('a', 'old', now).holdMs);
      expect(hold.remainingMs('a', 'old', now)).toBe(waits[i]);
      now += waits[i]!;
      // The wait over, one attempt may go out.
      expect(hold.remainingMs('a', 'old', now)).toBe(0);
    }
    expect(waits).toEqual([15 * MIN, HOUR, 4 * HOUR, 12 * HOUR, 12 * HOUR, 12 * HOUR]);
    expect([SIGN_IN_HOLD_BASE_MS, SIGN_IN_HOLD_CAP_MS]).toEqual([15 * MIN, 12 * HOUR]);
  });

  // Breaks: the user saves the right password and mail still does not come for hours.
  it('never holds a different sign-in, and starts it at the first wait', () => {
    const hold = createSignInHold();
    hold.refused('a', 'old', 0);
    hold.refused('a', 'old', 15 * MIN);
    expect(hold.remainingMs('a', 'new', 16 * MIN)).toBe(0);
    expect(hold.refused('a', 'new', 16 * MIN)).toEqual({ holdMs: 15 * MIN, attempt: 1 });
  });

  // Breaks: the primary, the pool and the user's own try, refused in the same
  // second, turn one refusal into a wait of hours.
  it('counts several refusals during one wait once, and keeps when it ends', () => {
    const hold = createSignInHold();
    hold.refused('a', 'old', 0);
    expect(hold.refused('a', 'old', 1)).toEqual({ holdMs: 15 * MIN - 1, attempt: 1 });
    expect(hold.remainingMs('a', 'old', 15 * MIN - 1)).toBe(1);
  });

  // Breaks: one account's wrong password stops the others, or a success leaves the
  // account waiting at a high rung after the next hiccup.
  it('is per account, and forgets it once it signs in', () => {
    const hold = createSignInHold();
    hold.refused('a', 'old', 0);
    expect(hold.remainingMs('b', 'old', 0)).toBe(0);
    hold.clear('a');
    expect(hold.remainingMs('a', 'old', 0)).toBe(0);
    expect(hold.refused('a', 'old', 0)).toEqual({ holdMs: 15 * MIN, attempt: 1 });
  });

  // Breaks: a connect that nobody can attribute holds back (or is held by) another.
  it.each([null, undefined, ''])('does nothing without an account or a sign-in (%s)', (nobody) => {
    const hold = createSignInHold();
    expect(hold.refused(nobody, 'old', 0)).toEqual({ holdMs: 0, attempt: 0 });
    expect(hold.refused('a', nobody, 0)).toEqual({ holdMs: 0, attempt: 0 });
    hold.refused('a', 'old', 0);
    hold.clear(nobody);
    expect(hold.remainingMs(nobody, 'old', 0)).toBe(0);
    expect(hold.remainingMs('a', nobody, 0)).toBe(0);
    expect(hold.remainingMs('a', 'old')).toBe(0); // real clock: long over
  });
});

describe('signInOf', () => {
  const password = (over: Partial<IMAPConfig> = {}): IMAPConfig => ({ host: 'Mail.Example.org', port: 993, secure: true, username: 'Me@example.org', password: 'one', ...over } as IMAPConfig);
  const browser = (): IMAPConfig => password({ password: undefined, authMethod: 'oauth2', oauthProvider: 'gmail', accessToken: 'at' } as Partial<IMAPConfig>);
  beforeEach(() => { h.getAccount.mockReset(); });

  // Breaks: a new password reads as the refused one and is held; or a changed port
  // reads as a new password and the refused one goes out again.
  it('changes with the password and the mailbox, and with nothing else', async () => {
    const before = await signInOf(password());
    expect(await signInOf(password({ host: ' mail.example.org', username: 'me@example.org', port: 143, secure: false }))).toBe(before);
    expect(await signInOf(password({ password: 'two' }))).not.toBe(before);
    expect(await signInOf(password({ username: 'other@example.org' }))).not.toBe(before);
    expect(h.getAccount).not.toHaveBeenCalled();
  });

  // Breaks: a browser account the server refuses is tried again at every token
  // refresh, or stays held after the user signed in again.
  it('follows a browser sign-in, not its hourly token', async () => {
    h.getAccount.mockResolvedValue({ createdAt: 100, accessToken: 'first' });
    const before = await signInOf(browser());
    h.getAccount.mockResolvedValue({ createdAt: 100, accessToken: 'second' });
    expect(await signInOf(browser())).toBe(before);
    h.getAccount.mockResolvedValue({ createdAt: 200, accessToken: 'third' });
    expect(await signInOf(browser())).not.toBe(before);
  });

  // Breaks: a token store that cannot be read right now stops the account from
  // connecting at all, or reads as "signed out".
  it('goes on when the token store cannot be read', async () => {
    h.getAccount.mockResolvedValue(null);
    const none = await signInOf(browser());
    h.getAccount.mockRejectedValue(new Error('locked'));
    expect(await signInOf(browser())).not.toBe(none);
  });
});
