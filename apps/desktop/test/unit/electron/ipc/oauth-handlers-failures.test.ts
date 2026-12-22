import { getLogLevel, OAuthError, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CASA 6.2.1: what the oauth:* channels tell the window when they fail.
 * Changed deliberately: they used to return `(error as Error).message`, and a
 * sign-in's message quotes the provider — the `error` parameter of the
 * redirect it sent ("Provider returned error: …"), a token endpoint's reply —
 * and a store's error can name the file it lives in.
 *
 * What breaks if this file fails: that text reaches the sign-in screens
 * again; a sign-in failure the user can act on (cancelled, timed out, access
 * not allowed, no lasting access) loses its own sentence or its code; or the
 * failure leaves no line (or the provider's words) in app.log.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  configured: true,
  startFlow: vi.fn(),
  cancel: vi.fn(),
  listAccounts: vi.fn(),
  reauth: vi.fn(() => [] as unknown[]),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: unknown[]) => unknown) => { h.handlers.set(name, fn); } },
  // The real token-store envelope runs below: no OS key store on this machine.
  safeStorage: { isEncryptionAvailable: () => false, getSelectedStorageBackend: () => 'basic_text', encryptString: vi.fn() },
}));
vi.mock('@sarvinbox/core', async (original) => ({
  ...(await original<typeof import('@sarvinbox/core')>()),
  isOAuthProviderConfigured: () => h.configured,
}));
vi.mock('../../../../electron/services/oauth-service', () => ({
  startOAuthFlow: h.startFlow, cancelOAuthFlow: h.cancel, listSignedInAccounts: h.listAccounts,
}));
vi.mock('../../../../electron/services/oauth-grant-sign-out', () => ({ signOutSignInNoMailboxUses: vi.fn() }));
vi.mock('../../../../electron/services/oauth-refresh-scheduler', () => ({ rescheduleOAuthAccount: vi.fn() }));
vi.mock('../../../../electron/services/reauth-registry', () => ({ listReauthRequired: h.reauth }));
vi.mock('../../../../electron/services/sarv-catalog-service', () => ({ fetchSarvCatalogForRenderer: vi.fn() }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { FAILURE_CODES } from '../../../../../../packages/core/src/utils/user-facing-error';
import { registerOAuthHandlers, SIGN_IN_FAILED_MESSAGE, signInFailure } from '../../../../electron/ipc/oauth-handlers';
import { sealJson } from '../../../../electron/services/safe-storage-envelope';
import { asPlatform } from '../../../helpers/as-platform';

const SENTINEL = 'SENTINEL-provider-said-something-for-me@sarv.com';
const invoke = (channel: string, ...args: unknown[]) =>
  h.handlers.get(channel)!({}, ...args) as Promise<{ success: boolean; error?: string; code?: string }>;

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  h.configured = true;
  h.startFlow.mockReset();
  h.cancel.mockReset();
  h.listAccounts.mockReset();
  h.reauth.mockReset().mockReturnValue([]);
  registerOAuthHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('oauth:startFlow — a failed sign-in in fixed words', () => {
  it.each([
    ['FLOW_CANCELLED', undefined, { success: false, error: 'Sign-in was cancelled.', code: 'CANCELLED' }],
    ['FLOW_TIMEOUT', undefined, { success: false, error: 'Sign-in was not finished within 5 minutes. Start it again when you are ready.' }],
    ['PROVIDER_ERROR', 'access_denied', { success: false, error: 'Access was not allowed, so Sarv Inbox could not sign in. Try again and allow access to continue.' }],
    ['PROVIDER_ERROR', SENTINEL, { success: false, error: 'The provider did not complete the sign-in. Try again.' }],
    ['NO_REFRESH_TOKEN', undefined, { success: false, error: "The provider did not allow Sarv Inbox to stay signed in. Remove Sarv Inbox's access in the provider's account settings, then try again." }],
    ['TOKEN_EXCHANGE_FAILED', undefined, { success: false, error: SIGN_IN_FAILED_MESSAGE }],
  ])('%s (%s) answers its own sentence, never the provider\'s words', async (code, detail, answer) => {
    h.startFlow.mockRejectedValue(new OAuthError(`Provider returned error: ${SENTINEL}`, code, detail));
    const res = await invoke('oauth:startFlow', 'gmail');
    expect(res).toEqual(answer);
    expect(JSON.stringify(res)).not.toContain('SENTINEL');
    // One line, naming the channel and the OAuth code (an identifier), never the message or detail.
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain(`[IPC] oauth:startFlow (${code}) failed`);
    expect(logs.containing('SENTINEL')).toEqual([]);
  });

  // Breaks: a network failure during the token exchange reads as the vague
  // fallback instead of "could not reach the server" (the shared classifier).
  it('words a dropped connection as a network failure', async () => {
    h.startFlow.mockRejectedValue(Object.assign(new Error(`getaddrinfo ENOTFOUND ${SENTINEL}`), { code: 'ENOTFOUND' }));
    const res = await invoke('oauth:startFlow', 'gmail');
    expect(res).toMatchObject({ success: false, code: 'NETWORK_UNREACHABLE' });
    expect(JSON.stringify(res)).not.toContain('SENTINEL');
    expect(logs.lines[0]).toContain('[IPC] oauth:startFlow failed');
  });

  // The sign-in itself worked; saving its tokens was
  // refused because this device has no keyring (Linux without Secret Service),
  // or macOS Keychain access was refused. Breaks: the window shows "Sign-in
  // could not be completed. Try again.", which no retry can fix, instead of
  // the sentence saying what to install or allow.
  it.each([
    ['linux', /^A system keyring is required to save secrets securely\./],
    ['darwin', /^macOS Keychain is unavailable\./],
  ] as const)('a token store refused for want of OS secure storage (%s) answers what to do, with its code', async (platform, sentence) => {
    h.startFlow.mockImplementation(async () => asPlatform(platform, () => sealJson([{ provider: 'gmail', email: SENTINEL, refreshToken: SENTINEL }])));
    const res = await invoke('oauth:startFlow', 'gmail');
    expect(res).toEqual({ success: false, error: expect.stringMatching(sentence), code: FAILURE_CODES.SECURE_STORAGE_UNAVAILABLE });
    expect(res.error).not.toBe(SIGN_IN_FAILED_MESSAGE);
    expect(JSON.stringify(res)).not.toContain('SENTINEL');
    expect(logs.containing('SENTINEL')).toEqual([]);
  });

  // Breaks: a build with no client id for the provider starts a flow anyway.
  it('refuses an unconfigured provider before any flow', async () => {
    h.configured = false;
    expect(await invoke('oauth:startFlow', 'gmail')).toEqual({ success: false, error: 'This sign-in is not available in this version of Sarv Inbox.' });
    expect(h.startFlow).not.toHaveBeenCalled();
  });

  // Breaks: a non-OAuth error is dressed up as a sign-in refusal.
  it('leaves any other error to the shared rule', () => {
    const other = new Error(SENTINEL);
    expect(signInFailure(other)).toBe(other);
  });
});

describe('the other oauth:* channels', () => {
  const broken = () => { throw Object.assign(new Error(`SQLITE_ERROR ${SENTINEL} /Users/sentinel/core.db`), { code: 'SQLITE_ERROR' }); };

  it.each([
    ['oauth:cancel', () => h.cancel.mockImplementation(broken), 'Could not cancel the sign-in.'],
    ['oauth:listAccounts', () => h.listAccounts.mockImplementation(broken), 'Could not load your signed-in accounts.'],
    ['oauth:listReauthRequired', () => h.reauth.mockImplementation(broken), 'Could not check which accounts need signing in again.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, arrange, sentence) => {
    arrange();
    const res = await invoke(channel);
    expect(res).toEqual({ success: false, error: sentence });
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain(`[IPC] ${channel} failed`);
    expect(logs.lines[0]).toContain("code: 'SQLITE_ERROR'");
    expect(logs.containing('SENTINEL')).toEqual([]);
  });
});
