import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { accountIdFor, accountLogLabel, getLogLevel, setLogLevel, setLogSink, setSarvBaseUrl } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the OAuth sign-in lines write to app.log (CLAUDE.md, Logging).
 *
 * A sign-in is keyed by provider and address, and its lines — refreshed,
 * proactively refreshed, a narrower grant, needs re-login / no longer, signed
 * out, could not be deleted — wrote both: `sarv:me@sarv.com` on every token
 * cycle, in the file a user attaches to a bug report. They now write the
 * provider and the account's label (oauth-log-label.ts). The errors the
 * service throws (shown to the user, and logged by their callers in turn)
 * name the provider only.
 *
 * What breaks if this file fails: an address (or an account id spelling it
 * out) reaches app.log from an OAuth path again, or the lines stop naming
 * the sign-in at all. A sentinel test over the REAL oauth-service, refresh
 * scheduler, core logger and token refresher; only the store, the network
 * gate and `fetch` are faked.
 */

const h = vi.hoisted(() => ({
  store: new Map<string, Record<string, unknown>>(),
  removeFails: false,
  tokenAnswer: (): Promise<Response> => Promise.reject(new Error('no token answer set')),
}));

vi.mock('electron', () => ({
  shell: { openExternal: async () => {} },
  app: { getPath: () => join(tmpdir(), 'sarvinbox-test'), getName: () => 'Sarv Inbox Test', isPackaged: false },
  powerMonitor: { on: () => {}, removeListener: () => {} },
  Notification: class {
    static isSupported() { return false; }
    on() {}
    show() {}
  },
}));
vi.mock('../../../../electron/shared', () => ({ getMainWindow: () => null, getSystemSuspended: () => false }));
vi.mock('../../../../electron/services/network-readiness', () => ({ waitForNetworkReady: async () => true }));
vi.mock('../../../../electron/services/oauth-token-store', () => {
  const key = (p: string, e: string) => `${p}:${e.toLowerCase()}`;
  return {
    getAccount: async (p: string, e: string) => h.store.get(key(p, e)) ?? null,
    saveAccount: async (a: Record<string, unknown>) => { h.store.set(key(String(a.provider), String(a.email)), a); },
    removeAccount: async (p: string, e: string) => {
      // The store's own wording for a failed rewrite quotes nothing, but a
      // caught error's message must never be logged as is anyway.
      if (h.removeFails) throw new Error(`could not rewrite the store for ${e}`);
      return h.store.delete(key(p, e));
    },
    listAccounts: async () => [...h.store.values()],
  };
});

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { rescheduleOAuthAccount, scheduleAccount, stopOAuthRefreshScheduler } from '../../../../electron/services/oauth-refresh-scheduler';
import { getValidAccessToken, signOut } from '../../../../electron/services/oauth-service';
import { clearAllReauthRequired } from '../../../../electron/services/reauth-registry';

const ADDRESS = 'Sentinel.Person@sarv.com';
/** How the account id spells the address: also never in a line. */
const ID_SPELLING = 'sentinel-person-sarv-com';
const SIGN_IN = `sarv:${accountLogLabel(accountIdFor(ADDRESS))}`;
const MINTED_AT = Math.floor(Date.now() / 1000) - 600;

const seed = (over: Record<string, unknown> = {}) => {
  h.store.set(`sarv:${ADDRESS.toLowerCase()}`, {
    provider: 'sarv', email: ADDRESS, accessToken: 'access-SECRET', refreshToken: 'refresh-SECRET',
    accessExpiresAt: Math.floor(Date.now() / 1000) + 3_600, scopes: ['openid', 'mail', 'llm:view'], updatedAt: MINTED_AT, ...over,
  });
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let logs: CapturedLogs;

beforeEach(() => {
  h.store.clear();
  h.removeFails = false;
  h.tokenAnswer = async () => json({ access_token: 'fresh-access', refresh_token: 'rotated-SECRET', expires_in: 600, scope: 'openid mail' });
  vi.stubGlobal('fetch', async (url: string) => (String(url).endsWith('/revoke') ? json({ revoked: true }) : h.tokenAnswer()));
  setSarvBaseUrl({ oauthBase: 'https://oauth.sarv.com' });
  clearAllReauthRequired();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => {
  logs.stop();
  // THE sentinel, over every line any test here wrote.
  for (const needle of [ADDRESS, ADDRESS.toLowerCase(), ID_SPELLING, 'SECRET']) {
    expect(logs.lines.filter((line) => line.includes(needle))).toEqual([]);
  }
  stopOAuthRefreshScheduler();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('OAuth sign-in lines name the provider and the account label, never the address', () => {
  // Breaks: every token cycle writes the address (refreshed, narrower grant).
  it('a refresh, and a refresh that narrowed the grant', async () => {
    seed();
    await expect(getValidAccessToken('sarv', ADDRESS, true)).resolves.toBe('fresh-access');
    expect(logs.containing(`[OAuth] ${SIGN_IN} refreshed — refresh_token ROTATED`)).toHaveLength(1);
    expect(logs.containing(`[OAuth] ${SIGN_IN} refresh returned a NARROWER grant — lost: llm:view`)).toHaveLength(1);
  });

  // Breaks: the scheduler's own lines (proactively refreshed, needs re-login,
  // no longer needs re-login) write the address.
  it('the scheduler: a proactive refresh, a dead session, and its recovery', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    seed({ accessExpiresAt: Math.floor(Date.now() / 1000) });
    await scheduleAccount('sarv', ADDRESS);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(logs.containing(`[OAuthRefresh] proactively refreshed ${SIGN_IN}`)).toHaveLength(1);

    h.tokenAnswer = async () => json({ error: 'invalid_grant', error_description: `token of ${ADDRESS} revoked` }, 400);
    seed({ accessExpiresAt: Math.floor(Date.now() / 1000) });
    await scheduleAccount('sarv', ADDRESS);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(logs.containing(`[OAuthRefresh] ${SIGN_IN} needs re-login`)).toHaveLength(1);

    // Breaks: the error the reauth gate throws (shown to the user, logged by
    // its callers) names the address.
    const gated = await getValidAccessToken('sarv', ADDRESS, true).catch((error: Error) => error);
    expect((gated as Error).message).toContain('OAuth session for this sarv sign-in needs an interactive sign-in');
    expect((gated as Error).message).not.toContain(ADDRESS);

    // The user signs in again.
    rescheduleOAuthAccount('sarv', ADDRESS);
    expect(logs.containing(`[OAuthRefresh] ${SIGN_IN} no longer needs re-login`)).toHaveLength(1);
  });

  // Breaks: removing an account writes its address (signed out, could not be deleted).
  it('sign-out, and a sign-out whose local delete failed', async () => {
    seed();
    const { revocation } = await signOut('sarv', ADDRESS);
    await revocation;
    expect(logs.containing(`[OAuth] ${SIGN_IN} signed out — revocation`)).toHaveLength(1);

    seed();
    h.removeFails = true;
    const second = await signOut('sarv', ADDRESS);
    await second.revocation;
    expect(logs.containing(`[OAuth] ${SIGN_IN} could not be deleted from this device: Error`)).toHaveLength(1);
  });

  // Breaks: "account gone" names the address (it reaches app.log through every
  // caller that logs the message).
  it('the account-gone error names the provider only', async () => {
    await expect(getValidAccessToken('sarv', ADDRESS)).rejects.toThrow('No OAuth account for this sarv sign-in');
  });
});
