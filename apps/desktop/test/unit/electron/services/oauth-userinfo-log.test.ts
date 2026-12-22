import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, getOAuthProvider, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { fetchUserInfoForTest } from '../../../../electron/services/oauth-service';

/**
 * The identity lookup of a sign-in (the request to the provider's userinfo
 * endpoint with the new access token) writes ONE line, as the token request
 * does (CASA 6.5.1): provider, endpoint origin, HTTP status, outcome and
 * duration. What breaks if this file fails: that step of the sign-in leaves no
 * trace in app.log again, or its line carries the user's address, the access
 * token or the provider's answer.
 */

vi.mock('electron', () => ({
  shell: { openExternal: vi.fn() },
  app: { getPath: () => join(tmpdir(), 'sarvinbox-test'), getName: () => 'Sarv Inbox Test', isPackaged: false },
}));

vi.mock('../../../../electron/services/oauth-token-store', () => ({
  getAccount: async () => null,
  saveAccount: async () => {},
  removeAccount: async () => false,
  listAccounts: async () => [],
}));

const ADDRESS = 'jane.sentinel@gmail.com';
const TOKEN = 'ya29.sentinel-access-token';
const BODY_TEXT = 'sentinel-provider-body';
const google = getOAuthProvider('gmail');

const realFetch = globalThis.fetch;
let fetchMock: ReturnType<typeof vi.fn>;
let logs: CapturedLogs;

beforeEach(() => {
  fetchMock = vi.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel }, { level: 'info' });
});

afterEach(() => {
  logs.stop();
  globalThis.fetch = realFetch;
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** The lookup's line(s), after checking nothing secret reached any line. */
function lookupLines(): string[] {
  for (const secret of [ADDRESS, 'jane.sentinel', TOKEN, BODY_TEXT, 'Jane Sentinel']) {
    expect(logs.containing(secret), secret).toEqual([]);
  }
  return logs.containing('[OAuth] Identity lookup');
}

describe('the identity lookup of a sign-in', () => {
  // Breaks: a successful lookup writes nothing, or names the account.
  it('logs one line for a lookup that answered with an address', async () => {
    fetchMock.mockResolvedValue(json({ email: ADDRESS, name: 'Jane Sentinel', picture: `https://x.example/${BODY_TEXT}` }));

    await expect(fetchUserInfoForTest(google, TOKEN)).resolves.toMatchObject({ email: ADDRESS });

    const lines = lookupLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[INFO\] \[oauth-service\] \[OAuth\] Identity lookup provider=gmail endpoint=https:\/\/openidconnect\.googleapis\.com answered status=200 ok in \d+ ms$/);
  });

  // Breaks: a refused lookup (an expired or wrong token) leaves no line, or
  // its line quotes the provider's error body.
  it('logs a refusal by its status', async () => {
    fetchMock.mockResolvedValue(json({ error: 'invalid_token', error_description: BODY_TEXT }, 401));

    await expect(fetchUserInfoForTest(google, TOKEN)).rejects.toMatchObject({ code: 'USERINFO_FAILED' });

    expect(lookupLines()).toEqual([expect.stringContaining('answered status=401 refused in')]);
  });

  // Breaks: an answer without an address, or one that is not JSON, is not
  // logged, or the line quotes it.
  it('logs an answer with no address, and one it could not read', async () => {
    fetchMock.mockResolvedValueOnce(json({ name: 'Jane Sentinel', note: BODY_TEXT }));
    await expect(fetchUserInfoForTest(google, TOKEN)).rejects.toMatchObject({ code: 'USERINFO_NO_EMAIL' });

    fetchMock.mockResolvedValueOnce(new Response(`<html>${BODY_TEXT}</html>`, { status: 200 }));
    await expect(fetchUserInfoForTest(google, TOKEN)).rejects.toThrow();

    expect(lookupLines()).toEqual([
      expect.stringContaining('answered status=200 no address in'),
      expect.stringMatching(/answered status=200 unreadable \(SyntaxError\) in \d+ ms$/),
    ]);
  });

  // Breaks: a lookup that never got an answer (offline, a refused redirect)
  // leaves no line, or the line quotes the network error, which can name hosts.
  it('logs a lookup that got no answer by the failure\'s kind', async () => {
    fetchMock.mockRejectedValue(Object.assign(new TypeError(`fetch failed ${BODY_TEXT}`), { cause: { code: 'ENOTFOUND' } }));

    await expect(fetchUserInfoForTest(google, TOKEN)).rejects.toThrow();

    expect(lookupLines()).toEqual([expect.stringMatching(/answered status=none failed \(\w+\) in \d+ ms$/)]);
  });
});
