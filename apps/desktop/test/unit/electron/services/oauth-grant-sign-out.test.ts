import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setSarvBaseUrl } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CASA 2.2.1: a Sarv sign-in made only for AI (no Sarv mailbox) had no sign-out.
 * Removing its AI provider deleted the provider and nothing else: the tokens
 * stayed on disk, the refresh scheduler kept them alive, and Sarv was never
 * told. `oauth:signOut` now ends it the way removing a mailbox does, through the
 * same `signOutGrantUnlessInUse`.
 *
 * What breaks if this file fails:
 *  - removing the AI provider leaves the Sarv tokens stored, or unrevoked;
 *  - the revocation goes out before the tokens are deleted (a quit in between
 *    keeps a live token on disk), or not as the JSON Sarv's endpoint takes;
 *  - a grant a Sarv MAILBOX still signs in with is revoked (that mailbox is
 *    signed out), including when the addresses differ only in case;
 *  - an unreadable account list is taken as "no mailbox uses it";
 *  - a network failure, a timeout or a refusal reads as revoked; or a removal
 *    waits on Sarv for more than 10 s;
 *  - a second sign-out sends a second request;
 *  - a value the window sent reaches the token store unchecked;
 *  - a log line carries the address or a token.
 *
 * Only the token store, the account registry and `fetch` are faked: the
 * sign-out is the real refresh scheduler, oauth-service and core revocation.
 */

const h = vi.hoisted(() => ({
  store: new Map<string, Record<string, unknown>>(),
  registry: [] as Array<{ id: string; imapConfig: Record<string, unknown> | null }>,
  registryThrows: false,
  registryReads: 0,
  /** The token store cannot be read (a locked keychain). */
  storeLocked: false,
  /** The order things happened in: token deletes and revocation requests. */
  events: [] as string[],
  revokeBodies: [] as Array<{ contentType: string | null; body: Record<string, unknown> }>,
  revokeAnswer: (): Promise<Response> => Promise.resolve(new Response(JSON.stringify({ revoked: true }), { status: 200 })),
  lines: [] as string[],
}));

vi.mock('electron', () => ({
  shell: { openExternal: async () => {} },
  app: { getPath: () => join(tmpdir(), 'sarvinbox-test'), getName: () => 'Sarv Inbox Test', isPackaged: false },
  powerMonitor: { on: () => {}, removeListener: () => {} },
  Notification: class { static isSupported() { return false; } on() {} show() {} },
}));
vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  createLogger: (name: string) => {
    const write = (level: string) => (...args: unknown[]) => { h.lines.push(`${level} [${name}] ${args.map(String).join(' ')}`); };
    return { info: write('INFO'), warn: write('WARN'), error: write('ERROR'), debug: write('DEBUG'), trace: write('TRACE') };
  },
}));
vi.mock('../../../../electron/shared', () => ({ getMainWindow: () => null, getSystemSuspended: () => false }));
vi.mock('../../../../electron/services/network-readiness', () => ({ waitForNetworkReady: async () => true }));
vi.mock('../../../../electron/services/accounts-registry', async () => {
  const actual = await vi.importActual<typeof import('../../../../electron/services/accounts-registry')>(
    '../../../../electron/services/accounts-registry',
  );
  return {
    oauthIdentityOf: actual.oauthIdentityOf,
    readRegistryAccounts: () => {
      h.registryReads++;
      if (h.registryThrows) throw new Error('addon failed to load');
      return [...h.registry];
    },
  };
});
vi.mock('../../../../electron/services/oauth-token-store', () => {
  const key = (p: string, e: string) => `${p}:${e.toLowerCase()}`;
  return {
    getAccount: async (p: string, e: string) => {
      if (h.storeLocked) throw new Error('Stored tokens are encrypted but safeStorage is unavailable');
      return h.store.get(key(p, e)) ?? null;
    },
    saveAccount: async (a: Record<string, unknown>) => { h.store.set(key(String(a.provider), String(a.email)), a); },
    removeAccount: async (p: string, e: string) => { h.events.push(`delete:${key(p, e)}`); return h.store.delete(key(p, e)); },
    listAccounts: async () => [...h.store.values()],
  };
});

import { REVOCATION_WAIT_MS } from '../../../../electron/services/account-revocation';
import { signOutGrantUnlessInUse, signOutSignInNoMailboxUses } from '../../../../electron/services/oauth-grant-sign-out';
import { stopOAuthRefreshScheduler } from '../../../../electron/services/oauth-refresh-scheduler';

const AI_ONLY = 'ai-only@sarv.com';
const MAILBOX = 'mailbox@sarv.com';
const REFRESH = 'rt-SENTINEL';

const seed = (provider: string, email: string, refreshToken = REFRESH) => {
  h.store.set(`${provider}:${email.toLowerCase()}`, {
    provider, email, accessToken: 'at-SENTINEL', refreshToken, accessExpiresAt: Math.floor(Date.now() / 1000) + 3_600, scopes: [], updatedAt: 1,
  });
};
const mailbox = (id: string, provider: string, username: string, authMethod = 'oauth2') =>
  ({ id, imapConfig: { authMethod, oauthProvider: provider, username } });
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  h.store.clear();
  h.registry = [];
  h.registryThrows = false;
  h.registryReads = 0;
  h.storeLocked = false;
  h.events.length = 0;
  h.revokeBodies.length = 0;
  h.lines.length = 0;
  h.revokeAnswer = () => Promise.resolve(json({ revoked: true }, 200));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!String(url).endsWith('/api/oauth/revoke')) throw new Error(`unexpected request to ${url}`);
    h.events.push('revoke');
    h.revokeBodies.push({ contentType: new Headers(init.headers).get('content-type'), body: JSON.parse(String(init.body)) });
    return h.revokeAnswer();
  });
  setSarvBaseUrl({ oauthBase: 'https://oauth.sarv.com' });
});
afterEach(() => {
  stopOAuthRefreshScheduler();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Nothing of the sign-in may reach a log line: not the address, not a token. */
const expectNothingSecretLogged = () => {
  for (const secret of [AI_ONLY, MAILBOX, 'SENTINEL']) expect(h.lines.filter((line) => line.includes(secret))).toEqual([]);
};

describe('oauth:signOut — a Sarv sign-in used only for AI', () => {
  // THE gap: tokens deleted from this device first, then the grant revoked at
  // Sarv's own endpoint, in the JSON it takes, with the refresh token.
  it('deletes the tokens, then revokes the grant at Sarv', async () => {
    seed('sarv', AI_ONLY);
    await expect(signOutSignInNoMailboxUses('sarv', AI_ONLY)).resolves.toBe('revoked');
    expect(h.events).toEqual([`delete:sarv:${AI_ONLY}`, 'revoke']);
    expect(h.store.size).toBe(0);
    expect(h.revokeBodies).toHaveLength(1);
    expect(h.revokeBodies[0].contentType).toMatch(/^application\/json/);
    expect(h.revokeBodies[0].body).toMatchObject({ token: REFRESH, token_type_hint: 'refresh_token' });
    expectNothingSecretLogged();
  });

  // A token Sarv no longer knows is the state we wanted: done.
  it.each([
    ['answers 200 with revoked: false', () => json({ revoked: false }, 200)],
    ['answers 400 invalid_grant', () => json({ error: 'invalid_grant' }, 400)],
  ])('reports revoked when Sarv %s (already ended)', async (_label, answer) => {
    seed('sarv', AI_ONLY);
    h.revokeAnswer = () => Promise.resolve(answer());
    await expect(signOutSignInNoMailboxUses('sarv', AI_ONLY)).resolves.toBe('revoked');
  });
});

describe('oauth:signOut — failure paths', () => {
  // Transient: offline. The tokens are still gone; the user must be told the
  // grant may be live.
  it('reports failed on a network failure, with the tokens still deleted', async () => {
    seed('sarv', AI_ONLY);
    h.revokeAnswer = () => Promise.reject(new TypeError('fetch failed'));
    await expect(signOutSignInNoMailboxUses('sarv', AI_ONLY)).resolves.toBe('failed');
    expect(h.store.size).toBe(0);
    expectNothingSecretLogged();
  });

  // Permanent: Sarv refuses (or is down). Nothing confirms the grant ended.
  it.each([
    ['refuses with 401', () => json({ error: 'invalid_client' }, 401)],
    ['answers 400 without saying the token is invalid', () => json({ error: 'invalid_request' }, 400)],
    ['rate-limits with 429', () => json({}, 429)],
    ['fails with 503', () => json({}, 503)],
  ])('reports failed when Sarv %s', async (_label, answer) => {
    seed('sarv', AI_ONLY);
    h.revokeAnswer = () => Promise.resolve(answer());
    await expect(signOutSignInNoMailboxUses('sarv', AI_ONLY)).resolves.toBe('failed');
    expect(h.store.size).toBe(0);
  });

  // Breaks: the Settings tab waits on a silent Sarv forever.
  it(`waits at most ${REVOCATION_WAIT_MS / 1000} s for Sarv, then reports failed`, async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    seed('sarv', AI_ONLY);
    h.revokeAnswer = () => new Promise(() => {});
    let outcome: string | undefined;
    void signOutSignInNoMailboxUses('sarv', AI_ONLY).then((value) => { outcome = value; });
    await vi.advanceTimersByTimeAsync(REVOCATION_WAIT_MS - 500);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome).toBe('failed');
    expect(h.store.size).toBe(0);
  });

  // Idempotent re-run: a second sign-out finds nothing to send and sends nothing.
  // It cannot confirm the grant ended, so it says failed, as account removal does.
  it('sends no second request on a re-run', async () => {
    seed('sarv', AI_ONLY);
    await expect(signOutSignInNoMailboxUses('sarv', AI_ONLY)).resolves.toBe('revoked');
    await expect(signOutSignInNoMailboxUses('sarv', AI_ONLY)).resolves.toBe('failed');
    expect(h.revokeBodies).toHaveLength(1);
  });

  // A token store that cannot be read has nothing to revoke with: the grant may
  // still be live, so it must read as failed, never as done or as kept.
  it('reports failed when the token store cannot be read', async () => {
    seed('sarv', AI_ONLY);
    h.storeLocked = true;
    await expect(signOutSignInNoMailboxUses('sarv', AI_ONLY)).resolves.toBe('failed');
    expect(h.events).toEqual([]);
    expect(h.lines.some((line) => line.startsWith('WARN') && line.includes('sign-out after AI provider removal failed'))).toBe(true);
    expectNothingSecretLogged();
  });

  // Unreadable ≠ empty: a list that cannot be read must not license a revocation.
  // Changed deliberately (1.5.4): answered 'unchecked', not
  // 'skipped' — the grant is kept AND still live, and with its AI provider
  // gone Settings has no other entry to end it, so the window must say so.
  // Breaks: the user believes the Sarv sign-in ended when it did not.
  it('keeps the sign-in when the account list cannot be read, and says it was not checked', async () => {
    seed('sarv', AI_ONLY);
    h.registryThrows = true;
    await expect(signOutSignInNoMailboxUses('sarv', AI_ONLY)).resolves.toBe('unchecked');
    expect(h.store.size).toBe(1);
    expect(h.events).toEqual([]);
    expect(h.lines.some((line) => line.startsWith('WARN') && line.includes('account list unreadable'))).toBe(true);
    expectNothingSecretLogged();
  });
});

describe('oauth:signOut — more than one account', () => {
  // Breaks: removing the AI provider signs the user's Sarv MAILBOX out with it.
  it.each([
    ['the same address', MAILBOX],
    ['the same address in another case, with spaces round it', '  Mailbox@SARV.com '],
  ])('keeps a grant a Sarv mailbox still signs in with (%s)', async (_label, asked) => {
    seed('sarv', MAILBOX);
    h.registry = [mailbox('acct-1', 'sarv', MAILBOX)];
    await expect(signOutSignInNoMailboxUses('sarv', asked)).resolves.toBe('skipped');
    expect(h.store.size).toBe(1);
    expect(h.events).toEqual([]);
    expectNothingSecretLogged();
  });

  // Only the grant asked about goes; the mailbox's own grant is untouched.
  it('ends the AI-only sign-in and leaves the Sarv mailbox signed in', async () => {
    seed('sarv', AI_ONLY, 'rt-ai-SENTINEL');
    seed('sarv', MAILBOX, 'rt-mailbox-SENTINEL');
    h.registry = [mailbox('acct-1', 'sarv', MAILBOX)];
    await expect(signOutSignInNoMailboxUses('sarv', AI_ONLY)).resolves.toBe('revoked');
    expect([...h.store.keys()]).toEqual([`sarv:${MAILBOX}`]);
    expect(h.revokeBodies.map((r) => r.body.token)).toEqual(['rt-ai-SENTINEL']);
  });

  // The same address on a mailbox that does not sign in with this grant does not keep it.
  it.each([
    ['a password Sarv mailbox', mailbox('acct-1', 'sarv', AI_ONLY, 'password')],
    ['a Gmail mailbox', mailbox('acct-1', 'gmail', AI_ONLY)],
  ])('ends the sign-in when only %s has the same address', async (_label, account) => {
    seed('sarv', AI_ONLY);
    h.registry = [account];
    await expect(signOutSignInNoMailboxUses('sarv', AI_ONLY)).resolves.toBe('revoked');
    expect(h.store.size).toBe(0);
  });
});

describe('oauth:signOut — what the window sends', () => {
  // Breaks: a crafted value reaches the account list or the token store.
  it.each([
    ['an unknown provider', 'evil', AI_ONLY],
    ['a provider that is not a string', 42, AI_ONLY],
    ['no address', 'sarv', ''],
    ['a blank address', 'sarv', '   '],
    ['an address that is not a string', 'sarv', { toString: (): string => AI_ONLY }],
    ['an address longer than any address', 'sarv', `${'a'.repeat(320)}@sarv.com`],
  ])('refuses %s before reading anything', async (_label, provider, email) => {
    seed('sarv', AI_ONLY);
    await expect(signOutSignInNoMailboxUses(provider, email)).rejects.toThrow('Unknown sign-in.');
    // A UserFacingError, so oauth:signOut answers these words (CASA 6.2.1).
    await expect(signOutSignInNoMailboxUses(provider, email)).rejects.toMatchObject({ name: 'UserFacingError' });
    expect(h.registryReads).toBe(0);
    expect(h.store.size).toBe(1);
    expect(h.events).toEqual([]);
  });
});

describe('signOutGrantUnlessInUse — the path account removal shares', () => {
  // Breaks: account removal's waits stack (the revocation must come back as its own promise).
  it('resolves once the tokens are deleted, handing back the revocation', async () => {
    seed('sarv', AI_ONLY);
    let answer: (response: Response) => void = () => {};
    h.revokeAnswer = () => new Promise((resolve) => { answer = resolve; });
    const ending = await signOutGrantUnlessInUse({ provider: 'sarv', email: AI_ONLY }, 'account removal');
    expect(h.store.size).toBe(0);
    if (!('revocation' in ending)) throw new Error('expected a revocation');
    await vi.waitFor(() => expect(h.events).toContain('revoke'));
    answer(json({ revoked: true }, 200));
    await expect(ending.revocation).resolves.toBe('revoked');
  });

  it('says why a grant was kept', async () => {
    h.registry = [mailbox('acct-1', 'sarv', MAILBOX)];
    await expect(signOutGrantUnlessInUse({ provider: 'sarv', email: MAILBOX }, 'account removal')).resolves.toEqual({ kept: 'in-use' });
    h.registryThrows = true;
    await expect(signOutGrantUnlessInUse({ provider: 'sarv', email: MAILBOX }, 'account removal')).resolves.toEqual({ kept: 'unreadable' });
  });
});
