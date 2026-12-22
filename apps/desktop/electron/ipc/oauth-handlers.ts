/**
 * OAuth IPC Handlers
 *
 * Thin bridge from renderer to the main-process OAuth service.
 */

import {
  allowedSarvReputationOrigin,
  errorDiagnostic,
  FAILURE_CODES,
  getOAuthProvider,
  isOAuthProviderConfigured,
  listOAuthProviders,
  OAuthError,
  UserFacingError,
  type OAuthProviderId,
} from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { signOutSignInNoMailboxUses } from '../services/oauth-grant-sign-out';
import { rescheduleOAuthAccount } from '../services/oauth-refresh-scheduler';
import {
  cancelOAuthFlow,
  listSignedInAccounts,
  startOAuthFlow,
} from '../services/oauth-service';
import { listReauthRequired } from '../services/reauth-registry';
import { fetchSarvCatalogForRenderer } from '../services/sarv-catalog-service';
import { ipcFailure } from '../utils/ipc-failure';

/** What a sign-in that failed for no reason recognised here tells the window. */
export const SIGN_IN_FAILED_MESSAGE = 'Sign-in could not be completed. Try again.';

/**
 * A sign-in's failure as a sentence for the window (CASA 6.2.1). An
 * `OAuthError` is told apart by its CODE, never its message: a provider's
 * refusal quotes the `error` parameter of the redirect it sent, and a token
 * endpoint's refusal its reply. Anything else is returned as it is, for the
 * shared classifier (no network, timed out…) or the fallback.
 */
export function signInFailure(error: unknown): unknown {
  if (!(error instanceof OAuthError)) return error;
  switch (error.code) {
    case 'FLOW_CANCELLED':
      return new UserFacingError('Sign-in was cancelled.', { code: FAILURE_CODES.CANCELLED });
    case 'FLOW_TIMEOUT':
      return new UserFacingError('Sign-in was not finished within 5 minutes. Start it again when you are ready.');
    case 'PROVIDER_ERROR':
      // `detail` is the provider's `error` parameter; only the one standard
      // value gets its own sentence, and nothing of it is quoted.
      return new UserFacingError(error.detail === 'access_denied'
        ? 'Access was not allowed, so Sarv Inbox could not sign in. Try again and allow access to continue.'
        : 'The provider did not complete the sign-in. Try again.');
    case 'NO_REFRESH_TOKEN':
      return new UserFacingError("The provider did not allow Sarv Inbox to stay signed in. Remove Sarv Inbox's access in the provider's account settings, then try again.");
    default:
      return error;
  }
}

/** `channel` plus the OAuth code (an identifier, never text), for the one log line. */
const signInContext = (channel: string, error: unknown): string => {
  const { code } = errorDiagnostic(error);
  return error instanceof OAuthError && code ? `${channel} (${code})` : channel;
};

export function registerOAuthHandlers(): void {
  ipcMain.handle('oauth:listProviders', async () => {
    try {
      const providers = listOAuthProviders().map((p) => ({
        id: p.id,
        label: p.label,
        purpose: p.purpose,
        configured: Boolean(p.clientId),
        imapHost: p.imap?.host ?? null,
        smtpHost: p.smtp?.host ?? null,
        llmBaseUrl: p.llmBaseUrl ?? null,
        apiBaseUrl: p.apiBaseUrl ?? null,
        edgeBaseUrl: p.edgeBaseUrl ?? null,
        // Where Sarv's reputation service answers, or null when this build has
        // none (no build does until the service runs). Only main's registry
        // carries a dev build's override, so the Blocklists tab asks here
        // rather than reading its own copy.
        reputationOrigin: p.id === 'sarv' ? allowedSarvReputationOrigin() : null,
      }));
      return { success: true, data: providers };
    } catch (error) {
      return ipcFailure('oauth:listProviders', error, 'Could not load the sign-in options.');
    }
  });

  ipcMain.handle('oauth:startFlow', async (_event, providerId: OAuthProviderId) => {
    try {
      if (!isOAuthProviderConfigured(providerId)) {
        return { success: false, error: 'This sign-in is not available in this version of Sarv Inbox.' };
      }
      const account = await startOAuthFlow(providerId);
      // Newly signed-in / re-authed account: arm its proactive refresh.
      rescheduleOAuthAccount(account.provider, account.email);
      const provider = getOAuthProvider(providerId);
      return {
        success: true,
        data: {
          provider: account.provider,
          purpose: provider.purpose,
          email: account.email,
          displayName: account.displayName,
          imap: provider.imap ?? null,
          smtp: provider.smtp ?? null,
          llmBaseUrl: provider.llmBaseUrl ?? null,
          apiBaseUrl: provider.apiBaseUrl ?? null,
          edgeBaseUrl: provider.edgeBaseUrl ?? null,
          scopes: account.scopes,
        },
      };
    } catch (error) {
      return ipcFailure(signInContext('oauth:startFlow', error), signInFailure(error), SIGN_IN_FAILED_MESSAGE);
    }
  });

  // Abort an in-flight interactive sign-in (user hit Back / closed the modal).
  // Frees the loopback port and rejects the pending startFlow with FLOW_CANCELLED
  // so the button becomes clickable again.
  ipcMain.handle('oauth:cancel', async () => {
    try {
      cancelOAuthFlow();
      return { success: true };
    } catch (error) {
      return ipcFailure('oauth:cancel', error, 'Could not cancel the sign-in.');
    }
  });

  ipcMain.handle('oauth:listAccounts', async () => {
    try {
      const accounts = await listSignedInAccounts();
      // Never expose tokens to the renderer.
      const safe = accounts.map((a) => ({
        provider: a.provider,
        email: a.email,
        displayName: a.displayName,
        scopes: a.scopes,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      }));
      return { success: true, data: safe };
    } catch (error) {
      return ipcFailure('oauth:listAccounts', error, 'Could not load your signed-in accounts.');
    }
  });

  /**
   * Which accounts are waiting for the user to sign in again.
   *
   * PULLED by the renderer on mount, because the push (`oauth:reauth-required`)
   * can be emitted while no window is listening — during startup, after a
   * renderer reload, or while the app sat in the background. Without this the
   * banner would depend on having been present at the exact moment of failure.
   */
  ipcMain.handle('oauth:listReauthRequired', async () => {
    try {
      return { success: true, data: listReauthRequired() };
    } catch (error) {
      return ipcFailure('oauth:listReauthRequired', error, 'Could not check which accounts need signing in again.');
    }
  });

  /**
   * Ends a sign-in whose last AI provider the user removed (a Sarv sign-in used
   * only for AI, CASA 2.2.1): tokens deleted, then the grant revoked, exactly as
   * removing a mailbox does. Main decides, not the window: a grant a configured
   * mailbox still uses is kept ('skipped'). Answers the revocation's outcome.
   */
  ipcMain.handle(
    'oauth:signOut',
    async (_event, providerId: unknown, email: unknown) => {
      try {
        return { success: true, data: { revocation: await signOutSignInNoMailboxUses(providerId, email) } };
      } catch (error) {
        // A refused value is a UserFacingError ("Unknown sign-in.").
        return ipcFailure('oauth:signOut', error, 'Could not sign out of that account.');
      }
    },
  );

  /**
   * One Sarv CAI catalog list (providers, models or zones) for the AI pickers.
   * Main fetches it with the account's bearer, from main's own Sarv API base
   * URL; the renderer names only the account and the list. There is no channel
   * that hands an access token to the renderer: the Sarv token is also the Sarv
   * mailbox's XOAUTH2 credential (CASA I-2). Answers plain data — `{ ok, body }`
   * or `{ ok: false, status, code, message }` — because an Error's own
   * properties do not survive IPC.
   */
  ipcMain.handle('oauth:sarvCatalog', (_event, request: unknown) => fetchSarvCatalogForRenderer(request));
}
