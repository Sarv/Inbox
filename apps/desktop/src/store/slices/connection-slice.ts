import type { SMTPConfig } from '@sarvinbox/core';
import { failureCause } from '@sarvinbox/core/error-diagnostic';
import { accountLogLabel } from '@sarvinbox/core/log-labels';
import { hostForLog } from '@sarvinbox/core/log-text';
import { createLogger } from '@sarvinbox/core/logger';
import { createSingleFlight } from '@sarvinbox/core/single-flight';
import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';

import type { AccountRevocation } from '../../../electron/services/account-revocation';
import { EMAIL_PROVIDERS } from '../../config/email-providers';
import { isAIAssistEnabled } from '../../services/agent-settings';
import { getDefaultProvider, removeOAuthProvidersForAccount, reportAIUnhealthy, syncAIProviderToMain } from '../../services/ai-service';
import { isOnboardingPending } from '../../services/onboarding-progress';
import { forgetImageTrustAccount, setImageTrustAccount } from '../../utils/remote-images';
import { connectAccountId, loadSavedCredentials, loadSavedSmtpCredentials, saveCredentials, clearCredentials, saveSmtpCredentials, clearSmtpCredentials, deriveSmtpFromImap, extractSecrets, forgetLegacySecretsFor, loadSmtpConfigured, saveSmtpConfigured, migrateAccounts, upsertAccount, removeAccount, saveAccounts, saveActiveAccountId, saveSecretToVault, setAccountMirrored, accountIdFor, normalizeAccount, vaultHasPassword, effectiveSmtpConfig, loadQuotaCache, saveQuotaCache, isSecurityRefusal, type SecretKind, type VaultSave } from '../helpers';
import type { ConnectionSlice, EmailStore, SecretNotSaved, SliceCreator, StoredAccount } from '../types';

// Concurrent connects to the SAME account join one run.
//
// Mount, window focus, network-online and the reconnect ladder all reach for the
// connection independently, and React's StrictMode double-invokes the mount
// effect in development — so two connects to the same account overlapped on
// every cold start. The second one entered the main process while the first was
// still opening ("Already connected or connecting"), which force-reconnected the
// half-open socket out from under it and surfaced as a spurious startup error:
//
//   Already connected or connecting
//   forceReconnect: tearing down current (possibly zombie) connection
//   IMAP connect error: IMAPError: Unexpected close
//
// It also ran this function's side effects twice — a vault write, a credential
// save, a registry upsert and a background sync per duplicate call. Keyed by
// ACCOUNT id, so switching accounts still connects both.
const connectInFlight = createSingleFlight<void>();

const connectionLogger = createLogger('connection-store');

const initialAccounts = migrateAccounts();
const initialActiveAccount =
  initialAccounts.accounts.find((a) => a.id === initialAccounts.activeAccountId) ?? null;

// The active account's OWN sending config — never the shared legacy global key,
// which is per-app (not per-account) and would leak another account's SMTP.
// An account that hasn't verified SMTP has no config (null), so the setup form
// prefills from its IMAP rather than a foreign host.
const initialSmtpConfigured = initialActiveAccount
  ? initialActiveAccount.smtpConfigured
  : loadSmtpConfigured();
const initialSmtpConfig = initialActiveAccount
  ? effectiveSmtpConfig(initialActiveAccount)
  : loadSavedSmtpCredentials();

// Last-known storage usage per account, so the sidebar bar is populated on the
// first paint instead of appearing a round-trip later.
const initialQuotaCache = loadQuotaCache();

const isEntryFor = (entry: SecretNotSaved, accountId: string, kind: SecretKind): boolean =>
  entry.accountId === accountId && entry.kind === kind;

/**
 * Put the `kind` password in `config` into main's vault under `acctId`, and
 * record a refusal for the banner (`secretsNotSaved`) instead of dropping it.
 * A `{ success: false }` answer used to be ignored, the plaintext was
 * stripped, and the password typed this session was then saved nowhere: the
 * next launch asked for it again with nothing said. It is never
 * written anywhere else (no plaintext at rest); the session keeps working from
 * memory and "Try again" sends it once more.
 *
 * `adding`: main admits an account it does not list yet on the sign-in proof
 * its probe recorded, which lasts ten minutes from that probe. A save that
 * finds it expired (ACCOUNT_UNAVAILABLE) signs in again once — main records a
 * fresh proof — re-sends the account list (its registry row was refused for
 * the same reason), and saves again.
 */
async function vaultSecret(
  acctId: string,
  kind: SecretKind,
  config: Record<string, any> | null | undefined,
  adding: boolean,
  set: (partial: Partial<EmailStore>) => void,
  get: () => EmailStore,
): Promise<VaultSave> {
  let saved = await saveSecretToVault(acctId, kind, config);
  if (saved.status === 'refused' && adding && kind === 'imap' && saved.code === FAILURE_CODES.ACCOUNT_UNAVAILABLE && config?.password) {
    let reproved = false;
    try {
      reproved = (await window.electronAPI.imap.probeCredentials(config as any, acctId))?.success === true;
    } catch { /* stays refused */ }
    if (reproved) {
      saveAccounts(get().accounts);
      saved = await saveSecretToVault(acctId, kind, config);
    }
  }
  const entries = get().secretsNotSaved ?? [];
  const others = entries.filter((entry) => !isEntryFor(entry, acctId, kind));
  if (saved.status === 'refused') {
    connectionLogger.warn(`The ${kind} password of ${accountLogLabel(acctId)} was not saved (${saved.code ?? 'no code'}); it is kept for this session only`);
    // Main's answer is always a fixed sentence; a coded one other than "not
    // configured" names the cause the user can act on (a locked keychain).
    const detail = saved.code && saved.code !== FAILURE_CODES.ACCOUNT_UNAVAILABLE && saved.error ? saved.error : null;
    set({ secretsNotSaved: [...others, { accountId: acctId, kind, detail, adding }] });
  } else if (saved.status === 'saved' && others.length !== entries.length) {
    set({ secretsNotSaved: others });
  }
  return saved;
}

/**
 * The config holding `entry`'s password in memory: the account's row (a
 * password typed this session stays there until the app quits), else the live
 * config while it is the active account. Null when neither has one.
 */
function inMemorySecretConfig(state: EmailStore, entry: SecretNotSaved): Record<string, any> | null {
  const row = state.accounts.find((a) => a.id === entry.accountId);
  const own = entry.kind === 'imap' ? row?.imapConfig : row?.smtpConfig;
  if (extractSecrets(own as Record<string, any> | null | undefined)) return own as Record<string, any>;
  const live = entry.kind === 'imap' ? state.imapConfig : state.smtpConfig;
  return state.activeAccountId === entry.accountId && extractSecrets(live as Record<string, any> | null) ? live as Record<string, any> : null;
}

/**
 * One connect attempt for one account — the body of `connect()`, lifted out so
 * the slice method is just "resolve the identity, then coalesce". It is
 * deliberately NOT re-entrant per account: it writes the vault, localStorage
 * credentials, the account registry and the active-account pointer, none of
 * which tolerates a concurrent second pass over the same account.
 */
async function doConnect(
  acctId: string,
  config: Parameters<ConnectionSlice['connect']>[0],
  set: (partial: Partial<EmailStore>) => void,
  get: () => EmailStore,
): Promise<void> {
  // Labels only (CLAUDE.md, Logging): the account id spells out its owner's
  // address, and the username IS one, so neither is written as it is.
  const label = accountLogLabel(acctId);
  connectionLogger.info(`connect ${label} to ${hostForLog(config.host)}`);
  // A saved account's config arrives stripped of its password. The renderer
  // never reads it back: main injects the vaulted password itself (only for the
  // host it was saved for), keyed by the account id passed here. A password the
  // user just typed (login / edit form) is sent as-is and re-vaulted below.
  let connectConfig = config;
  const activeAtStart = get().activeAccountId;
  try {
    const result = await window.electronAPI.imap.connect(connectConfig, acctId);
    // What main answered, never the answer itself: it carries the config back.
    connectionLogger.info(`connect ${label}: ${result.success ? 'connected' : `not connected (${result.code ?? 'no code'})`}`);

    if (result.success) {

      // Main repaired an account that was marked oauth2 but whose server
      // rejected the token (it reconnected using the vaulted app password).
      // Adopt the correction here so every persistence path below — vault,
      // localStorage credentials, registry — records it and the repair sticks
      // instead of re-running on every launch.
      if (result.healedAuthMethod) {
        connectionLogger.warn(`connect ${label}: sign-in method repaired, oauth2 → ${result.healedAuthMethod}`);
        connectConfig = {
          ...connectConfig,
          authMethod: result.healedAuthMethod,
          accessToken: undefined,
          refreshToken: undefined,
          oauthProvider: undefined,
        };
      }

      set({
        connected: true,
        imapConfig: connectConfig,
        connectionStatus: 'connected',
        showConnectedMessage: true,
        needsReauth: false,
        connectionSecurityIssue: null,
      });

      // Hide connected message after 5 seconds
      setTimeout(() => {
        set({ showConnectedMessage: false });
      }, 5000);

      // Persist the secret to the encrypted vault (keyed by account id), then
      // save the NON-secret config to localStorage (saveCredentials strips).
      // A refusal is kept for the banner, never ignored (vaultSecret).
      const adding = !get().accounts.some((a) => a.id === acctId);
      const saved = await vaultSecret(acctId, 'imap', connectConfig, adding, set, get);
      saveCredentials(connectConfig, { vaulted: saved.status === 'saved' });

      // Register/refresh this account in the multi-account registry and make
      // it the active one.
      // Sending config is PER-ACCOUNT: take it from this account's existing
      // registry entry, NOT from the shared global store field (which may hold
      // another account's SMTP). An account that hasn't verified SMTP carries
      // none (null) — connectSmtp/markSmtpConfigured are the only writers of a
      // real config. This also cleans any earlier cross-account contamination:
      // an unconfigured account is re-stamped with null here.
      const existing = get().accounts.find((a) => a.id === acctId);
      const isReconnectOfActive = !!existing && existing.id === get().activeAccountId;
      const isOauth = (connectConfig as { authMethod?: string }).authMethod === 'oauth2';
      // PRESERVE sending (SMTP) across an IMAP (re)connect. Re-authing IMAP —
      // e.g. after a webmail password change — must NEVER wipe or reset the
      // account's SMTP. Prefer the account's own stored config; for a reconnect
      // of the ACTIVE account, fall back to the live store value so an entry
      // that held SMTP only under the legacy global key isn't dropped. OAuth
      // accounts still DERIVE their SMTP (immune to the same-email crossing).
      const preservedConfigured = existing?.smtpConfigured || (isReconnectOfActive && get().smtpConfigured) || false;
      const preservedConfig = existing?.smtpConfig ?? (isReconnectOfActive ? get().smtpConfig : null) ?? null;
      const acctSmtpConfig = isOauth
        ? effectiveSmtpConfig({ ...(existing ?? ({} as StoredAccount)), imapConfig: connectConfig })
        : (preservedConfigured ? preservedConfig : null);
      const acctSmtpConfigured = isOauth ? !!acctSmtpConfig : preservedConfigured;
      const account: StoredAccount = {
        id: acctId,
        email: config.username,
        imapConfig: connectConfig,
        smtpConfig: acctSmtpConfig,
        smtpConfigured: acctSmtpConfigured,
      };
      // (The image-trust caches follow the `activeAccountId` written below —
      // see followActiveAccount.)
      saveActiveAccountId(acctId);
      // Keep the global store fields + legacy localStorage in sync with THIS
      // account, so the SMTP form and banner read the active account's own
      // sending config (not a leftover from another account).
      saveSmtpConfigured(acctSmtpConfigured);
      if (acctSmtpConfig) saveSmtpCredentials(acctSmtpConfig);
      // NEVER clear SMTP on an IMAP reconnect — only a brand-new account (never
      // seen before) starts with a clean SMTP slate. This is what stopped an
      // IMAP re-auth from wiping a working SMTP config.
      else if (!existing) clearSmtpCredentials();
      set({
        accounts: upsertAccount(get().accounts, account),
        activeAccountId: acctId,
        smtpConfig: acctSmtpConfig,
        smtpConfigured: acctSmtpConfigured,
      });

      // A reconnect outside first-run setup should retain the completed gate.
      // Inside the wizard, email is only its first connection: keep AI/model
      // and antivirus available until the user opens their inbox.
      try {
        if (!isOnboardingPending()) localStorage.setItem('sarvinbox-onboarding-complete', 'true');
      } catch { /* ignore */ }

      // Set up sync progress listener (remove old first to prevent accumulation)
      window.electronAPI.imap.removeSyncProgressListener();
      window.electronAPI.imap.onSyncProgress((status) => {
        get().handleSyncProgress(status);
      });

      await get().loadFolders();

      // Kick the full multi-folder email sync in the BACKGROUND — do NOT await
      // it. The connection is established and the folder list is loaded, so the
      // account is usable now; emails stream into the view via the
      // sync-progress listener above + the per-folder section reloads. Awaiting
      // it here made EVERY connect path block on a potentially long, contended
      // sync — the "Sign in with Sarv" / "Verify & Continue" button stayed
      // spinning long after the account had actually connected, worst while other
      // accounts were mid background-sync on the shared main thread. A sync
      // failure is not a connect failure (the socket is up), so it's logged, not
      // thrown.
      connectionLogger.info(`connect ${label}: folders loaded, syncing in the background`);
      void get().syncEmails().catch((e) =>
        connectionLogger.warn(`background sync after connecting ${label} failed: ${failureCause(e)}`),
      );
    } else {
      // The server would not encrypt a STARTTLS account (CASA M-5): keep the
      // message for the banner, and tag the error so callers can tell it from
      // a blip or a rejected password.
      // Not connected, said plainly: the banner keys off `connected`, which an
      // account switch leaves describing the account switched away from.
      // Only while the account it was for is still the active one: a late
      // refusal from an account the user already switched away from must not
      // mark the account now shown as disconnected.
      // An untrusted certificate (CASA 4.1.2) is shown the same way: main
      // already asked about it, and the remedy is in the account settings.
      if (isSecurityRefusal(result.code) && get().activeAccountId === activeAtStart) {
        set({ connectionSecurityIssue: result.error ?? null, connectionSecurityCode: result.code, connected: false, connectionStatus: 'disconnected' });
      }
      throw Object.assign(new Error(result.error || 'Failed to connect'), { code: result.code });
    }
  } catch (error) {
    // Transient startup/connection failures self-heal via the main-process
    // reconnect ladder — log concisely (not a stack), and only what kind of
    // failure it was: its message can quote the server. The throw still
    // propagates so callers (manual connect) can react.
    connectionLogger.warn(`connect ${label} failed (reconnect will retry): ${failureCause(error)}`);
    throw error;
  }
}

/**
 * The slice's `set`, watching `activeAccountId`. Whenever a write changes it —
 * a switch, a connect, an add and its rollback, removing the last account, a
 * registry hydrate — the remote-image trust caches follow it, from this ONE
 * place. They used to be repointed by hand at two of those sites: adding a
 * second account left them on the first, so the new account's mail was judged
 * against the old account's lists and "Load images" / "Trust this sender" were
 * written into the old account's database.
 *
 * The STARTTLS refusals (CASA M-5) follow it the same way: they describe the
 * account they happened on, so a change of account drops them unless the same
 * write sets them (a rollback restoring the previous account's). Kept, they
 * made the banner blame one account's server while another was active — after
 * an add, or with no account left at all. And the account now on screen loses
 * its background-sync refusal mark: its own connect speaks for it from here,
 * and a mark kept would come back stale, after the user fixed its settings,
 * the moment they switched away.
 */
export function followActiveAccount(
  set: Parameters<SliceCreator<ConnectionSlice>>[0],
  get: () => EmailStore,
): Parameters<SliceCreator<ConnectionSlice>>[0] {
  return ((partial: Parameters<typeof set>[0], replace?: boolean) => {
    const before = get()?.activeAccountId ?? null;
    (set as (p: typeof partial, r?: boolean) => void)(partial, replace);
    const after = get()?.activeAccountId ?? null;
    if (after === before) return;
    setImageTrustAccount(after);
    const written = partial && typeof partial === 'object' ? partial : {};
    const stale: Partial<EmailStore> = {};
    if (!('connectionSecurityIssue' in written)) Object.assign(stale, { connectionSecurityIssue: null, connectionSecurityCode: null });
    if (!('smtpSecurityIssue' in written)) Object.assign(stale, { smtpSecurityIssue: null, smtpSecurityCode: null });
    const marks = get()?.backgroundSecurityRefusals;
    if (after && marks && after in marks) {
      const { [after]: _onScreen, ...rest } = marks;
      stale.backgroundSecurityRefusals = rest;
    }
    if (Object.keys(stale).length > 0) (set as (p: Partial<EmailStore>) => void)(stale);
  }) as Parameters<SliceCreator<ConnectionSlice>>[0];
}

export const createConnectionSlice: SliceCreator<ConnectionSlice> = (set, get) =>
  connectionSlice(followActiveAccount(set, get), get);

const connectionSlice = (
  set: Parameters<SliceCreator<ConnectionSlice>>[0],
  get: () => EmailStore,
): ConnectionSlice => ({
  connected: false,
  // Derive from the ACTIVE ACCOUNT's own config (secrets stripped — the vault
  // re-hydrates them on connect), NOT the legacy single-account `loadSavedCredentials`
  // store. That legacy store is per-app, not per-account: removing one account can
  // leave it empty/stale, which nulled imapConfig even though activeAccountId still
  // resolved to a valid account — the app then flashed the inbox then "No account
  // connected". Fall back to the legacy store only when there's no active account
  // record yet (first-run / pre-migration). Mirrors the SMTP config above.
  imapConfig: initialActiveAccount?.imapConfig ?? loadSavedCredentials(),
  accounts: initialAccounts.accounts,
  activeAccountId: initialAccounts.activeAccountId,
  deletingAccountIds: [],
  accountActionError: null,
  secretsNotSaved: [],
  checkingConnection: true,
  connectionStatus: 'disconnected',
  // True only after a DEFINITIVE auth rejection — the one case where we
  // prompt the user to re-enter the password. Transient disconnects never
  // set this, so they show the cached inbox + background reconnect instead
  // of a blocking sign-in dialog.
  needsReauth: false,
  connectionSecurityIssue: null,
  smtpSecurityIssue: null,
  showConnectedMessage: false,
  quota: initialActiveAccount ? (initialQuotaCache[initialActiveAccount.id] ?? null) : null,
  quotaByAccount: initialQuotaCache,
  quotaLoading: false,
  smtpConnected: false,
  smtpConfig: initialSmtpConfig,
  smtpConfigured: initialSmtpConfigured,

  loadQuota: async (accountId) => {
    const target = accountId ?? get().activeAccountId ?? undefined;
    // Marks the bar as refreshing so it can hold its place (last-known value, or
    // a placeholder on the very first look) instead of vanishing and popping back.
    set({ quotaLoading: true });
    try {
      const res = await window.electronAPI.emails.getQuota?.(target);
      // An account switch may have landed while this was in flight. The answer
      // describes `target`, so applying it to whoever is active NOW would show
      // one mailbox's usage under another — the exact confusion this fixes.
      // The newer load owns `quotaLoading`; don't clear it on its behalf.
      if (get().activeAccountId !== (target ?? null)) return;
      if (res?.success) {
        const quota = res.data ?? null;
        // Remember it per account: switching back paints instantly, and a cold
        // start opens with the last-known number already on screen. A null is
        // recorded too — "this server has no quota" is an answer, and knowing it
        // is what keeps the placeholder from reappearing on every refresh.
        const quotaByAccount = { ...get().quotaByAccount };
        if (target) quotaByAccount[target] = quota;
        saveQuotaCache(quotaByAccount);
        set({ quota, quotaByAccount });
      }
      set({ quotaLoading: false });
    } catch {
      /* best-effort — quota is informational, never fail loudly */
      if (get().activeAccountId === (target ?? null)) set({ quotaLoading: false });
    }
  },

  checkConnection: async () => {
    set({ checkingConnection: true });
    try {
      const result = await window.electronAPI.imap.isConnected();
      if (result.success && result.data) {
        connectionLogger.info('checkConnection: main reports connected');
        set({ connected: true, checkingConnection: false, connectionStatus: 'connected', needsReauth: false, connectionSecurityIssue: null });

        // Set up sync progress listener if connected (remove old first to prevent accumulation)
        window.electronAPI.imap.removeSyncProgressListener();
        window.electronAPI.imap.onSyncProgress((status) => {
          get().handleSyncProgress(status);
        });

        return true;
      }
      set({ checkingConnection: false });
      return false;
    } catch (error) {
      connectionLogger.error(`checkConnection failed: ${failureCause(error)}`);
      set({ checkingConnection: false });
      return false;
    }
  },

  connect: async (config, options) => {
    // The account id (also its vault key). A form editing an existing account
    // names it: the connect runs as that id, never one minted from the
    // settings (an edit used to mint a second account). Otherwise match an
    // existing account by email + IMAP host so a reconnect reuses its stored id
    // + DB, while the SAME address on a DIFFERENT provider becomes a separate
    // account. Resolved BEFORE the single-flight join because it is this
    // connect's identity — what decides whether another caller is asking for
    // the same thing.
    const acctId = options?.accountId || connectAccountId(get().accounts, config.username, config.host);

    const pending = connectInFlight.pending(acctId);
    if (pending) {
      connectionLogger.info(`connect ${accountLogLabel(acctId)} already in flight — joining it`);
      return pending;
    }

    return connectInFlight.run(acctId, () => doConnect(acctId, config, set, get));
  },

  disconnect: async () => {
    try {
      // Stop IDLE before disconnecting
      if (get().idleActive) {
        await get().stopIdle();
      }
      window.electronAPI.imap.removeSyncProgressListener();
      const result = await window.electronAPI.imap.disconnect();
      if (result.success) {
        // Plain disconnect of the active connection. Full account REMOVAL (drop
        // from the registry, switch to another) is removeAccountById.
        set({ connected: false, imapConfig: null, syncStatus: null, smtpConnected: false, smtpConfigured: false });
        clearCredentials();
        saveSmtpConfigured(false);
      }
    } catch (error) {
      connectionLogger.error(`disconnect failed: ${failureCause(error)}`);
      throw error;
    }
  },

  reconnect: async () => {
    const { imapConfig, connectionStatus } = get();
    if (!imapConfig || connectionStatus === 'reconnecting') {
      return;
    }

    connectionLogger.info('reconnecting');
    set({ connectionStatus: 'reconnecting' });

    try {
      // Main injects the vaulted password for this account (see doConnect).
      const reconnectAcctId = connectAccountId(get().accounts, imapConfig.username, imapConfig.host);
      const result = await window.electronAPI.imap.connect(imapConfig, reconnectAcctId);
      if (result.success) {
        connectionLogger.info('reconnected');
        set({
          connected: true,
          connectionStatus: 'connected',
          showConnectedMessage: true,
          needsReauth: false,
          connectionSecurityIssue: null,
        });

        // Set up sync progress listener (remove old first to prevent accumulation)
        window.electronAPI.imap.removeSyncProgressListener();
        window.electronAPI.imap.onSyncProgress((status) => {
          get().handleSyncProgress(status);
        });

        // Hide connected message after 5 seconds
        setTimeout(() => {
          set({ showConnectedMessage: false });
        }, 5000);

        // Reload folders
        await get().loadFolders();

        // Restart IDLE
        await get().startIdle('INBOX');
      } else {
        if (isSecurityRefusal(result.code)) set({ connectionSecurityIssue: result.error ?? null, connectionSecurityCode: result.code, connected: false });
        throw new Error(result.error || 'Reconnection failed');
      }
    } catch (error) {
      connectionLogger.error(`reconnect failed: ${failureCause(error)}`);
      set({ connectionStatus: 'disconnected' });
    }
  },

  handleDisconnection: () => {
    connectionLogger.info('main reports disconnected');
    set({
      connected: false,
      connectionStatus: 'disconnected',
      idleActive: false,
      idleFolder: null,
      syncing: false,
    });
  },

  handleReconnection: () => {
    // Main's reconnect ladder self-healed; mirror the manual reconnect()
    // success path so the sidebar stops claiming "Server Disconnected".
    connectionLogger.info('main reconnected — restoring connection state');
    set({
      connected: true,
      connectionStatus: 'connected',
      needsReauth: false,
      connectionSecurityIssue: null,
      showConnectedMessage: true,
      // A fresh socket gets a clean sync-health slate: drop the failure streak and
      // any "Sync issue" surface. If sync keeps failing on the new connection it
      // re-raises after the usual threshold, so this can't hide a persistent fault.
      syncTrouble: false,
      syncFailStreak: 0,
      // Bodies that failed while the connection was flapping (e.g. "Body fetch
      // returned empty result") were marked failed to stop a retry loop. On a
      // fresh connection they're retryable again — clear the ledger so the open
      // email and prefetch re-fetch instead of dead-ending on "Unable to load".
      failedBodies: new Set<string>(),
    });
    setTimeout(() => {
      set({ showConnectedMessage: false });
    }, 5000);
    // Catch up on whatever landed while the renderer thought it was
    // offline; main already resumed sync/IDLE internally.
    get().loadFolders().catch(() => {});
    get().startIdle('INBOX').catch(() => {});
    get().loadQuota?.();
  },

  setConnectionStatus: (status) => {
    set({ connectionStatus: status });
    if (status === 'connected') {
      set({ showConnectedMessage: true });
      setTimeout(() => {
        set({ showConnectedMessage: false });
      }, 5000);
    }
  },

  connectSmtp: async (explicit?: SMTPConfig) => {
    const { imapConfig, smtpConfig, activeAccountId } = get();
    // The refusal flag is the active account's: only write it while the
    // account this attempt was for is still active.
    const stillActive = () => get().activeAccountId === activeAccountId;
    // Prefer an explicitly supplied config (from the SMTP setup form), then the
    // saved SMTP config, then a best-effort derivation from IMAP.
    const config: SMTPConfig | null =
      explicit ?? smtpConfig ?? (imapConfig ? deriveSmtpFromImap(imapConfig) : null);
    if (!config) throw new Error('No IMAP or SMTP config available');

    // SMTP secrets are stored in the vault under the OWNING account's id.
    const acctId = activeAccountId
      ?? (imapConfig ? accountIdFor(imapConfig.username, imapConfig.host) : null);

    // Nothing to authenticate with. nodemailer turns this into
    // `Missing credentials for "LOGIN"` plus a full stack trace — and because
    // SmtpConnector re-runs on every IMAP connect, that fired on every startup.
    // Fail fast and quietly instead: sending genuinely isn't set up, so the
    // "Set up sending" affordance is the real fix, not a doomed connection.
    // A saved account's config is stripped; main injects the vaulted password
    // (for this host only), so here we only need to know one exists.
    const hasSmtpCredential = !!(
      config.password
      || (config as any).accessToken
      || (config as any).refreshToken
      || config.authMethod === 'oauth2'
      || (await vaultHasPassword([acctId, imapConfig ? accountIdFor(imapConfig.username, imapConfig.host) : null], 'smtp'))
    );
    if (!hasSmtpCredential) {
      throw new Error(`No sending credentials stored for ${config.host} — set up sending for this account.`);
    }

    try {
      connectionLogger.info(`SMTP connect${acctId ? ` ${accountLogLabel(acctId)}` : ''} to ${hostForLog(config.host)}`);
      const result = await window.electronAPI.smtp.connect(config, acctId ?? undefined);

      if (result.success) {
        // Store the SMTP secret in the encrypted vault; state/disk keep metadata
        // only. A refusal is kept for the banner, never ignored (vaultSecret).
        const saved = acctId ? await vaultSecret(acctId, 'smtp', config as Record<string, any>, false, set, get) : null;
        set({ smtpConnected: true, smtpConfig: config });
        if (stillActive()) set({ smtpSecurityIssue: null });
        saveSmtpCredentials(config, { vaulted: saved?.status === 'saved' });
        // Persist the SMTP config onto the ACTIVE account in the registry, so
        // switching away and back (or reconnecting) restores it from the DB
        // instead of re-prompting. connect() only stamps the account at
        // IMAP-connect time (before SMTP setup), so without this the entry
        // stays stale and selectAccount would wipe sending config.
        const { accounts, activeAccountId } = get();
        const acct = activeAccountId ? accounts.find((a) => a.id === activeAccountId) : null;
        if (acct) set({ accounts: upsertAccount(accounts, { ...acct, smtpConfig: config }) });
        connectionLogger.info('SMTP connected');
      } else {
        // The sending server would not encrypt (CASA M-5). Every caller but the
        // settings form swallows this error (startup, lazy send), so without
        // the flag mail just waits in the Outbox with no reason shown.
        if (isSecurityRefusal(result.code) && stillActive()) set({ smtpSecurityIssue: result.error ?? null, smtpSecurityCode: result.code });
        throw new Error(result.error || 'Failed to connect to SMTP server');
      }
    } catch (error) {
      connectionLogger.error(`SMTP connect failed: ${failureCause(error)}`);
      throw error;
    }
  },

  disconnectSmtp: async () => {
    try {
      await window.electronAPI.smtp.disconnect();
      set({ smtpConnected: false });
      connectionLogger.info('SMTP disconnected');
    } catch (error) {
      connectionLogger.error(`SMTP disconnect failed: ${failureCause(error)}`);
    }
  },

  retrySecretSaves: async () => {
    // An entry for an account that is gone (removed, or an add that rolled
    // back) has nothing left to save.
    const listed = (get().secretsNotSaved ?? []).filter((entry) => get().accounts.some((a) => a.id === entry.accountId));
    set({ secretsNotSaved: listed });
    for (const entry of listed) {
      const config = inMemorySecretConfig(get(), entry);
      if (config) await vaultSecret(entry.accountId, entry.kind, config, entry.adding, set, get);
    }
    return (get().secretsNotSaved ?? []).length === 0;
  },

  dismissSecretsNotSaved: () => set({ secretsNotSaved: [] }),

  markSmtpConfigured: (value = true) => {
    set({ smtpConfigured: value });
    saveSmtpConfigured(value);
    // Mirror the configured flag onto the active account's registry entry so it
    // survives account switches / reconnects (see connectSmtp for the rationale).
    const { accounts, activeAccountId, smtpConfig } = get();
    const acct = activeAccountId ? accounts.find((a) => a.id === activeAccountId) : null;
    if (acct) {
      set({ accounts: upsertAccount(accounts, { ...acct, smtpConfigured: value, smtpConfig: smtpConfig ?? acct.smtpConfig }) });
    }
  },

  removeSmtp: async () => {
    // Drop the live SMTP session (best-effort — may not be open).
    try { await window.electronAPI.smtp.disconnect(); } catch { /* ignore */ }
    // Clear the global store fields + legacy localStorage keys (this account's
    // own sending login is being deleted; another login whose vault write was
    // refused stays — clearSmtpCredentials)...
    const { accounts, activeAccountId, smtpConfig } = get();
    const acct = activeAccountId ? accounts.find((a) => a.id === activeAccountId) : null;
    saveSmtpConfigured(false);
    clearSmtpCredentials({ forget: acct?.smtpConfig ?? smtpConfig });
    // ...and the active account's own registry entry, so it stays removed across
    // switches and restarts (the persisted registry is the source of truth).
    const patch: any = { smtpConnected: false, smtpConfigured: false, smtpConfig: null, smtpSecurityIssue: null };
    if (acct) patch.accounts = upsertAccount(accounts, { ...acct, smtpConfigured: false, smtpConfig: null });
    set(patch);
    connectionLogger.info('SMTP removed for the active account');
  },

  setAccountIdentities: (accountId, aliases) => {
    const { accounts } = get();
    const acct = accounts.find((a) => a.id === accountId);
    if (!acct) return;
    // Store the raw aliases; upsertAccount → normalizeAccount canonicalises them
    // (own address first, trimmed, invalid dropped, deduped). saveAccounts mirrors
    // the result to localStorage + the durable DB registry.
    const next = upsertAccount(accounts, { ...acct, identities: aliases });
    set({ accounts: next });
    saveAccounts(next);
  },

  selectAccount: async (accountId) => {
    const { accounts, activeAccountId } = get();
    if (accountId === activeAccountId) return true;
    const acct = accounts.find((a) => a.id === accountId);
    if (!acct) return false;

    // Point the main process at this account (creates its runtime if needed).
    // A REFUSAL (`success: false`) means main is exactly where it was —
    // accounts:setActive is transactional: it does not list the account, could
    // not read its registry, or could not open or switch to it and put the
    // previous account back. So the switch stops here: going on would show, and
    // act on, the current account's mailbox under the selected account's name.
    // (A call that failed outright still repoints the renderer, as before: main
    // may or may not have moved.)
    try {
      const activation = await window.electronAPI.accounts.setActive(accountId);
      if (activation?.success === false) {
        connectionLogger.warn(`Account switch refused by main for ${accountLogLabel(accountId)} — staying on the current account`);
        return false;
      }
    } catch (e) {
      connectionLogger.error(`setActive ${accountLogLabel(accountId)} failed: ${failureCause(e)}`);
    }

    // Make this account's credentials the "current" ones and reset the mailbox
    // view so the previous account's folders/emails don't linger. (The image
    // trust sources follow the `activeAccountId` set below — followActiveAccount.)
    saveActiveAccountId(accountId);
    saveCredentials(acct.imapConfig);
    // Resolve the account's REAL sending config: OAuth accounts always send via
    // their provider's SMTP (derived, immune to the same-email crossing);
    // password accounts use their verified stored config. An unconfigured
    // password account carries none (not a stale/foreign one).
    const acctSmtpConfig = effectiveSmtpConfig(acct);
    const acctSmtpConfigured = !!acctSmtpConfig;
    if (acctSmtpConfig) saveSmtpCredentials(acctSmtpConfig); else clearSmtpCredentials();
    saveSmtpConfigured(acctSmtpConfigured);
    // Reset the SELECTION + stale mail (so the previous account's messages never
    // show under this one, and this account's INBOX auto-selects), but DON'T
    // blank `folders` — loadFolders() below replaces them atomically, avoiding a
    // "No folders yet" flash. connectionStatus 'reconnecting' (not
    // 'disconnected') so a normal switch never flashes "Server Disconnected".
    // Don't force connectionStatus to 'reconnecting' on switch — an already-live
    // background connection stays 'connected' (no "Connecting…" flash). The
    // status is confirmed/updated by the adopt-or-connect step below.
    set({
      activeAccountId: accountId,
      imapConfig: acct.imapConfig,
      smtpConfig: acctSmtpConfig,
      smtpConfigured: acctSmtpConfigured,
      smtpConnected: false,
      emails: [],
      selectedFolderId: null,
      selectedEmailId: null,
      selectedVirtualFolder: null,
      viewingSnoozed: false,
      viewingAICategory: null,
      sectionData: {},
      // Storage usage is per-account. Show THIS account's last-known figure
      // straight away (kept per account, so a switch back is instant) rather
      // than the account we're leaving. With no cached figure the bar holds its
      // place as a placeholder — `quotaLoading` — and fills in when the server
      // answers, so the sidebar never reflows.
      quota: get().quotaByAccount[accountId] ?? null,
      quotaLoading: true,
    });

    // Show this account's cached mailbox IMMEDIATELY from its own local DB — no
    // network wait. loadFolders() lists folders, auto-selects INBOX, and loads
    // its cached emails; both reads hit the (now-active) account's SQLite file.
    await get().loadFolders();
    await get().loadLabels();
    // Re-read THIS account's quota. Nothing else on the switch path does: the
    // adopt branch below returns early, and only a full syncEmails() or a fresh
    // connect refreshes it — so without this the bar kept the previous
    // account's numbers for as long as the app stayed up.
    get().loadQuota?.(accountId);

    // ADOPT an already-live background connection instead of tearing it down and
    // reconnecting. Every account keeps its own connection alive, so switching
    // BACK is instant and never flashes "Connecting…". Only when this account
    // isn't currently connected do we run a real (background) connect.
    try {
      const r = await window.electronAPI.imap.isConnected();
      if (r?.success && r.data) {
        set({ connected: true, connectionStatus: 'connected' });
        get().startIdle('INBOX').catch(() => {});
        // Light freshness pull — no teardown/reconnect.
        get().syncSingleFolder('INBOX').catch(() => {});
        return true;
      }
    } catch { /* fall through to a real connect */ }

    set({ connectionStatus: 'reconnecting' });
    get().connect(acct.imapConfig).catch((e) => {
      connectionLogger.error(`selectAccount: background connect ${accountLogLabel(accountId)} failed: ${failureCause(e)}`);
    });
    return true;
  },

  addAccount: async (imapConfig, opts) => {
    // Reuse the existing account if this exact email + IMAP host is already
    // connected (avoids a duplicate); otherwise mint an id keyed by email + host
    // so the same address on a different provider gets its own account + DB.
    const id = connectAccountId(get().accounts, imapConfig.username, imapConfig.host);

    // VERIFY BEFORE PERSISTING. Everything below mutates durable state (active
    // account, localStorage credentials, the main-process runtime) and — when
    // the id above matched an existing account — OVERWRITES that account in
    // place. Proving the credentials first means a failed add can no longer
    // damage a working mailbox: an unverified oauth2 config used to be written
    // to localStorage before connect() was even attempted, so one failed
    // sign-in permanently converted a live app-password account and every sync
    // after it died at AUTH.
    if (!opts?.alreadyVerified) {
      // For the account id it will be saved under: the certificate approved
      // for it (or approved during this probe) is the one the probe dials with.
      const probe = await window.electronAPI.imap.probeCredentials(imapConfig as any, id);
      if (!probe.success) {
        throw new Error(probe.error || 'Could not sign in with those settings');
      }
    }

    // The probe passed, so a commit is expected to succeed — but snapshot what
    // we're about to replace anyway, so a late failure restores the previous
    // account rather than stranding the app on a half-added one.
    const prev = {
      activeAccountId: get().activeAccountId,
      imapConfig: get().imapConfig,
      smtpConfig: get().smtpConfig,
      smtpConfigured: get().smtpConfigured,
      smtpConnected: get().smtpConnected,
      connected: get().connected,
      connectionStatus: get().connectionStatus,
      connectionSecurityIssue: get().connectionSecurityIssue,
      smtpSecurityIssue: get().smtpSecurityIssue,
      connectionSecurityCode: get().connectionSecurityCode ?? null,
      smtpSecurityCode: get().smtpSecurityCode ?? null,
      folders: get().folders,
      emails: get().emails,
      selectedFolderId: get().selectedFolderId,
      selectedEmailId: get().selectedEmailId,
      sectionData: get().sectionData,
    };

    // Ask main to spin up a fresh runtime (its own DB) and point to it BEFORE
    // connecting, so the new account's data lands in its own database.
    // `adding`: this account is not in main's registry until the connect below
    // succeeds, and main opens a database for an unlisted id only on this call.
    // A REFUSAL means main is still on the previous account; connecting now
    // would sync the new account's mail into THAT database. Nothing durable has
    // changed yet, so stop here with nothing to roll back.
    let activation: { success?: boolean; error?: string } | undefined;
    try {
      activation = await window.electronAPI.accounts.setActive(id, { adding: true });
    } catch (e) {
      connectionLogger.error(`setActive (add) ${accountLogLabel(id)} failed: ${failureCause(e)}`);
    }
    if (activation?.success === false) {
      connectionLogger.warn(`Adding ${accountLogLabel(id)} refused by main — nothing was changed`);
      throw new Error(activation.error || 'Could not prepare the new account. Try again.');
    }
    saveActiveAccountId(id);
    saveCredentials(imapConfig);
    saveSmtpConfigured(false);
    set({
      activeAccountId: id,
      imapConfig,
      smtpConfig: null,
      smtpConfigured: false,
      smtpConnected: false,
      connected: false,
      folders: [],
      emails: [],
      selectedFolderId: null,
      selectedEmailId: null,
      sectionData: {},
    });

    try {
      // connect() upserts the account into the registry, loads folders, syncs.
      // The SMTP overlay then prompts for this account's sending setup.
      await get().connect(imapConfig);
    } catch (error) {
      // Put the previous account back — both the durable pointers and the view
      // state — so a failed add leaves the app exactly as it found it.
      connectionLogger.error(`addAccount: connecting ${accountLogLabel(id)} failed after a passing probe (${failureCause(error)}) — rolling back`);
      // Main must move back too, and say so. If it REFUSES (its registry cannot
      // be read, or the previous account cannot be reopened), it is still on
      // the half-added account — showing the previous account's name over it
      // would send that account's actions into the wrong database. Then no
      // account is shown as active: the previous one stays saved as the active
      // account (the next launch, or a click in the switcher, reopens it).
      let mainRestored = true;
      if (prev.activeAccountId) {
        try {
          const restored = await window.electronAPI.accounts.setActive(prev.activeAccountId);
          mainRestored = restored?.success !== false;
        } catch (e) {
          connectionLogger.error(`setActive (rollback) ${accountLogLabel(prev.activeAccountId)} failed: ${failureCause(e)}`);
        }
      }
      saveActiveAccountId(prev.activeAccountId);
      if (prev.imapConfig) saveCredentials(prev.imapConfig);
      else clearCredentials();
      saveSmtpConfigured(prev.smtpConfigured);
      if (mainRestored) {
        set(prev);
      } else {
        connectionLogger.warn(`Rolling back the add: main refused to return to ${accountLogLabel(prev.activeAccountId)} — no account is active`);
        set({ ...prev, activeAccountId: null, connected: false, connectionStatus: 'disconnected', folders: [], emails: [], selectedFolderId: null, selectedEmailId: null, sectionData: {} });
      }
      throw error;
    }

    // Mailbox activation and its initial sync have already succeeded. A labels
    // refresh is auxiliary: reporting it as a failed add prompts users to retry
    // credentials that worked and can hide a fully connected account.
    try { await get().loadLabels(); }
    catch (error) { connectionLogger.warn(`Account connected; label refresh will retry later: ${failureCause(error)}`); }
  },

  // Self-heal OAuth mail accounts. OAuth accounts are stored durably by the main
  // process (oauth-accounts.json / oauth:listAccounts) AND in the renderer
  // registry. If the renderer registry is lost/corrupted (e.g. migrateAccounts
  // rebuilds from only the legacy password creds after a bad read), an OAuth
  // account like Gmail silently disappears from the list even though its DB +
  // tokens survive. Reconciling from main on startup re-adds any missing one.
  // The id is accountIdFor(email, host) — the SAME id the original add used — so
  // it reuses the existing per-id DB (no re-download). Skips 'sarv' (its mailbox
  // is password-based; a sarv OAuth entry may be an AI sign-in, not a mailbox).
  reconcileOAuthAccounts: async () => {
    try {
      const res = await window.electronAPI?.oauth?.listAccounts?.();
      if (!res?.success || !Array.isArray(res.data) || res.data.length === 0) return;
      let accounts = get().accounts;
      let changed = false;
      for (const oa of res.data) {
        if (oa.provider !== 'gmail' && oa.provider !== 'microsoft' && oa.provider !== 'yahoo') continue;
        const preset = EMAIL_PROVIDERS.find((p) => p.oauthProviderId === oa.provider);
        if (!preset) continue;
        const id = accountIdFor(oa.email, preset.imapHost);
        const already = accounts.some((a) =>
          a.id === id ||
          ((a.email || '').toLowerCase() === oa.email.toLowerCase() &&
            ((a.imapConfig?.host as string) || '').toLowerCase() === preset.imapHost.toLowerCase()));
        if (already) continue;
        const account = normalizeAccount({
          id,
          email: oa.email,
          imapConfig: {
            host: preset.imapHost,
            port: preset.imapPort,
            secure: preset.imapSecurity === 'ssl',
            username: oa.email,
            authMethod: 'oauth2',
            oauthProvider: oa.provider,
          },
          smtpConfig: null,
          smtpConfigured: false,
        } as StoredAccount, accounts);
        accounts = upsertAccount(accounts, account);
        changed = true;
        connectionLogger.warn(`Re-hydrated OAuth account ${accountLogLabel(id)} (${oa.provider}) from main — it was missing from the local registry`);
      }
      if (changed) {
        const activeAccountId = get().activeAccountId || accounts[0]?.id || null;
        set({ accounts, activeAccountId });
        saveAccounts(accounts);
        if (activeAccountId) saveActiveAccountId(activeAccountId);
      }
    } catch (e) {
      connectionLogger.warn(`reconcileOAuthAccounts failed: ${failureCause(e)}`);
    }
  },

  // Hydrate the in-memory registry from the DURABLE DB registry (the main-owned
  // accounts table — the new source of truth). Merges any account the DB knows
  // about that the local (localStorage-derived) registry is missing, so a lost
  // or corrupt localStorage can no longer make an account disappear: the DB was
  // mirrored while localStorage was still intact, and main also seeds it from
  // its own durable stores (oauth-accounts.json / imap-account.json). Existing
  // in-memory entries are kept as-is (they may carry live session config); the
  // DB only ADDS. Runs once at startup, BEFORE reconcile/auto-connect. Phase 1:
  // localStorage remains the fallback and is refreshed from the merged result.
  hydrateAccountsFromDb: async () => {
    try {
      const api = window.electronAPI?.accounts;
      if (!api?.list) return;
      const res = await api.list();
      if (!res?.success || !Array.isArray(res.data)) return;

      let accounts = get().accounts;
      let changed = false;
      for (const dto of res.data) {
        if (!dto?.id || !dto.email) continue;
        const already = accounts.some((a) =>
          a.id === dto.id ||
          ((a.email || '').toLowerCase() === dto.email.toLowerCase() &&
            ((a.imapConfig?.host as string) || '').toLowerCase() === ((dto.imapConfig?.host as string) || '').toLowerCase()));
        if (already) continue;
        const account = normalizeAccount({
          id: dto.id,
          email: dto.email,
          name: dto.name,
          imapConfig: dto.imapConfig,
          smtpConfig: (dto.smtpConfig as SMTPConfig | null) ?? null,
          smtpConfigured: !!dto.smtpConfigured,
          color: dto.color,
          includeInUnified: dto.includeInUnified,
          backgroundSync: dto.backgroundSync,
          notify: dto.notify,
        } as StoredAccount, accounts);
        accounts = upsertAccount(accounts, account);
        changed = true;
        connectionLogger.warn(`Hydrated account ${accountLogLabel(dto.id)} from the durable DB registry — it was missing locally`);
      }

      // Resolve the active account: prefer the current in-memory pointer, else
      // the DB's persisted one, else the first account.
      let activeAccountId = get().activeAccountId;
      if (!activeAccountId || !accounts.some((a) => a.id === activeAccountId)) {
        try {
          const act = await api.getActive?.();
          if (act?.success && act.data && accounts.some((a) => a.id === act.data)) {
            activeAccountId = act.data;
            changed = true;
          }
        } catch { /* ignore */ }
        if (!activeAccountId && accounts[0]) { activeAccountId = accounts[0].id; changed = true; }
      }

      if (changed) {
        set({ accounts, activeAccountId });
        saveAccounts(accounts);
        if (activeAccountId) saveActiveAccountId(activeAccountId);
      }
    } catch (e) {
      connectionLogger.warn(`hydrateAccountsFromDb failed: ${failureCause(e)}`);
    }
  },

  removeAccountById: async (accountId) => {
    const { accounts, activeAccountId } = get();
    // Nothing to do if it's gone, or already being removed (guards a double-click
    // that slips past the disabled button).
    if (!accounts.some((a) => a.id === accountId)) return undefined;
    if (get().deletingAccountIds.includes(accountId)) return undefined;

    // Mark "deleting" IMMEDIATELY — before any await — and keep the row in the
    // list. Removal awaits imap/smtp.disconnect(), which can BLOCK for the whole
    // op timeout when the connection is wedged (a flapping account is the common
    // case for removal), so without this the row stayed visible, clickable and
    // "connected" until the teardown finally landed. The row now shows
    // "Deleting…" and is disabled for the entire teardown instead.
    set({
      deletingAccountIds: [...get().deletingAccountIds, accountId],
      // Clear any stale failure from a previous attempt at this account.
      accountActionError: get().accountActionError?.id === accountId ? null : get().accountActionError,
    });
    // Main drops its registry row before the removal returns; a snapshot
    // mirrored meanwhile must not write it back (see setAccountMirrored).
    setAccountMirrored(accountId, false);

    const removedAccount = accounts.find((a) => a.id === accountId);
    try {
      if (accountId === activeAccountId) {
        // Tear down BOTH sessions for the removed account — previously only IMAP
        // was disconnected, so the SMTP session could linger after removal.
        try { await window.electronAPI.imap.disconnect(); } catch { /* ignore */ }
        try { await window.electronAPI.smtp.disconnect(); } catch { /* ignore */ }
      }

      // Permanently wipe the account's local footprint: its DB file (the legacy
      // sarvinbox.db if it was the primary — deleted so it's never recreated),
      // in-memory runtime, and vaulted secrets. Idempotent. Falls back to the
      // vault-only delete on an older main that lacks the fuller handler. This is
      // the failure-prone step; if it fails we surface it and KEEP the account
      // so the user can retry rather than being left half-removed. The main
      // handler RESOLVES with `{ success:false }` rather than rejecting, so a
      // silent false must be turned into a throw or the failure path is skipped.
      let revocation: AccountRevocation | undefined;
      if (window.electronAPI.accounts.remove) {
        const res = await window.electronAPI.accounts.remove(accountId);
        if (res && res.success === false) throw new Error(res.error || 'Failed to remove account');
        revocation = res?.revocation;
      } else {
        await window.electronAPI.secureCreds.delete(accountId);
      }

      // Persisted only now that the durable wipe succeeded: a failed removal
      // keeps the account, so its stored row (possibly its only copy of its
      // password) must still be there for the retry. Remaining rows are written
      // back as stored, secrets and all — see removeAccount.
      //
      // Read the list now, not at the start: the wait above can be 10 s while the
      // provider answers about the sign-in, and a list from before it would write
      // back an account removed meanwhile and drop one added meanwhile.
      const remaining = removeAccount(get().accounts, accountId);

      // If this account also backed an OAuth AI provider (Sarv is mailbox AND
      // LLM), prune that provider now. Otherwise getDefaultProvider() keeps
      // returning it and the extraction/body-rewrite loop retries forever against
      // a dead OAuth session ("No OAuth account for …"), spinning the event loop
      // until the app becomes unresponsive. Re-sync the main pipeline gate only
      // when a provider was actually removed.
      const oauthProvider = removedAccount?.imapConfig?.oauthProvider;
      if (oauthProvider && removedAccount?.email) {
        const pruned = removeOAuthProvidersForAccount(oauthProvider, removedAccount.email);
        if (pruned > 0) {
          void syncAIProviderToMain();
          // Nothing left to run AI on, so say so: AI Assist stays on and would
          // otherwise just do nothing. Main reports only a CHANGE of availability,
          // and it reported this one during the removal, while the provider was
          // still here to re-push, so its report raises no banner.
          if (!getDefaultProvider() && isAIAssistEnabled()) {
            reportAIUnhealthy('The account you removed was the sign-in for your AI provider. Connect a provider to turn AI back on.');
          }
        }
      }

      // Forget its cached storage figure with it, so re-adding the same address
      // can't briefly show the deleted account's usage.
      if (accountId in get().quotaByAccount) {
        const quotaByAccount = { ...get().quotaByAccount };
        delete quotaByAccount[accountId];
        saveQuotaCache(quotaByAccount);
        set({ quotaByAccount });
      }

      // Its remote-image trust lists go with its database, so re-adding the
      // same address (the same id) never starts from the old lists.
      forgetImageTrustAccount(accountId);

      // And the plaintext secrets an older build left in localStorage for it —
      // all of them once no account remains (CASA 6.6.1). Only after the
      // durable wipe: a failed removal keeps the account, and with it what may
      // be its only copy of its password.
      forgetLegacySecretsFor(removedAccount, remaining);

      // Only now that the durable wipe succeeded do we drop the row and move the
      // active account away, never onto another account being removed.
      if (accountId === get().activeAccountId) {
        set({ accounts: remaining });
        // Force a switch: activeAccountId still points at the removed one, so
        // selectAccount won't early-return. (selectAccount restores the next
        // account's own saved SMTP creds.) A switch main REFUSES must not leave
        // the deleted account active with its mail on screen: try the next one,
        // and with none left that opens, show no account (main is already on
        // its pre-account slot — the removal closed this account's runtime).
        let switched = false;
        for (const next of remaining) {
          if (get().deletingAccountIds.includes(next.id)) continue;
          if (await get().selectAccount(next.id)) { switched = true; break; }
        }
        if (!switched) {
          saveActiveAccountId(null);
          // The saved IMAP/SMTP creds went with forgetLegacySecretsFor above.
          saveSmtpConfigured(false);
          set({
            activeAccountId: null,
            connected: false,
            imapConfig: null,
            smtpConfig: null,
            smtpConfigured: false,
            smtpConnected: false,
            folders: [],
            emails: [],
            selectedFolderId: null,
            selectedEmailId: null,
            sectionData: {},
          });
        }
      } else {
        set({ accounts: remaining });
      }
      return revocation;
    } catch (err) {
      // Keep the account and re-enable its row with an inline error, so a failed
      // remove is recoverable instead of a stuck "Deleting…".
      set({
        accountActionError: {
          id: accountId,
          message: (err as Error)?.message || 'Failed to remove account',
        },
      });
      throw err;
    } finally {
      set({ deletingAccountIds: get().deletingAccountIds.filter((id) => id !== accountId) });
      // Removed: it is in no list any more. Kept (a failed removal): its row
      // must be mirrored again like any other account's.
      setAccountMirrored(accountId, true);
    }
  },
});
