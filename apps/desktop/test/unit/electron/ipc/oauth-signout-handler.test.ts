import { UserFacingError } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `oauth:signOut` is what Settings → AI providers calls when the last AI
 * provider on a Sarv sign-in is removed (CASA 2.2.1). The decision and the
 * sign-out live in `signOutSignInNoMailboxUses` (oauth-grant-sign-out.test.ts
 * drives them end to end); this pins the channel around it.
 *
 * What breaks if this file fails: the channel signs out on its own again (no
 * check that a mailbox still uses the grant, an unbounded wait on the
 * provider), it trusts the window's values as typed, or a refusal crosses IPC
 * as an Error instead of `success: false`.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  signOut: vi.fn(),
  legacySignOut: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...args: unknown[]) => unknown) => { h.handlers.set(name, fn); } } }));
vi.mock('../../../../electron/services/oauth-grant-sign-out', () => ({ signOutSignInNoMailboxUses: h.signOut }));
vi.mock('../../../../electron/services/oauth-refresh-scheduler', () => ({ rescheduleOAuthAccount: vi.fn(), signOutOAuthAccount: h.legacySignOut }));
vi.mock('../../../../electron/services/oauth-service', () => ({ cancelOAuthFlow: vi.fn(), listSignedInAccounts: vi.fn(), startOAuthFlow: vi.fn() }));
vi.mock('../../../../electron/services/reauth-registry', () => ({ listReauthRequired: () => [] }));
vi.mock('../../../../electron/services/sarv-catalog-service', () => ({ fetchSarvCatalogForRenderer: vi.fn() }));

import { registerOAuthHandlers } from '../../../../electron/ipc/oauth-handlers';

const signOut = (...args: unknown[]) => h.handlers.get('oauth:signOut')!({}, ...args);

beforeEach(() => {
  h.handlers.clear();
  h.signOut.mockReset();
  h.legacySignOut.mockReset();
  registerOAuthHandlers();
});

describe('oauth:signOut', () => {
  // Breaks: the window's values are narrowed or coerced before main checks them,
  // or the answer is not the outcome the AI tab shows.
  it.each(['revoked', 'failed', 'skipped', 'unsupported', 'unchecked'])('passes the raw values to the shared sign-out and answers %s', async (outcome) => {
    h.signOut.mockResolvedValue(outcome);
    const raw = { not: 'an address' };
    await expect(signOut('sarv', raw)).resolves.toEqual({ success: true, data: { revocation: outcome } });
    expect(h.signOut).toHaveBeenCalledExactlyOnceWith('sarv', raw);
  });

  // Breaks: the old unconditional sign-out (no mailbox check) is still reachable from the window.
  it('never calls the unconditional sign-out itself', async () => {
    h.signOut.mockResolvedValue('skipped');
    await signOut('sarv', 'me@sarv.com');
    expect(h.legacySignOut).not.toHaveBeenCalled();
  });

  // Breaks: a refused value rejects across IPC instead of answering plain data.
  // Changed deliberately (CASA 6.2.1): the service's refusal is a
  // UserFacingError now — its words cross as written; any other error's
  // message no longer does.
  it('answers a refusal as success: false', async () => {
    h.signOut.mockRejectedValue(new UserFacingError('Unknown sign-in.'));
    await expect(signOut('evil', 'me@sarv.com')).resolves.toEqual({ success: false, error: 'Unknown sign-in.' });
  });

  // Breaks (CASA 6.2.1): a token-store or provider error's text (it can quote
  // the provider's reply or the address) reaches the AI tab.
  it('answers any other failure with a fixed sentence', async () => {
    h.signOut.mockRejectedValue(new Error('SENTINEL invalid_grant for me@sarv.com'));
    const res = await signOut('sarv', 'me@sarv.com');
    expect(res).toEqual({ success: false, error: 'Could not sign out of that account.' });
  });
});
