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
import { answerCause } from '../../utils/answer-cause';
import { forgetImageTrustAccount, setImageTrustAccount } from '../../utils/remote-images';
import { choicesOf, loadAccountsToAdd, saveAccountsToAdd, sortByMainsList } from '../accounts-to-add';
import { NO_ACCOUNT_TO_CONNECT, showActionNotice } from '../action-notice';
import { connectAccountId, listenForRefusedAccounts, loadSavedCredentials, loadSavedSmtpCredentials, saveCredentials, clearCredentials, saveSmtpCredentials, clearSmtpCredentials, deriveSmtpFromImap, extractSecrets, forgetLegacySecretsFor, loadSmtpConfigured, saveSmtpConfigured, migrateAccounts, upsertAccount, removeAccount, saveAccounts, saveActiveAccountId, saveSecretToVault, setAccountMirrored, accountIdFor, normalizeAccount, vaultHasPassword, effectiveSmtpConfig, loadQuotaCache, saveQuotaCache, isSecurityRefusal, isSignInRefused, stripSecrets, type SecretKind, type VaultSave } from '../helpers';
import { withSavedNamesAndAliases } from '../identities';
import { accountForEmptyAllInboxes, ALL_INBOXES } from '../inbox-scope';
import { settingsOnScreen } from '../settings-on-screen';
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

/** The Reconnect (or refresh) the user is waiting for, per account: a second press joins it. */
const reconnectsInFlight = createSingleFlight<void>();

/**
 * The accounts whose connect in flight only repeats the saved sign-in: one the
 * app started itself, or Reconnect. A connect the user asks for does not join
 * that one: it may carry a password just typed, while the running attempt uses
 * the saved one the server is refusing.
 */
const savedSignInInFlight = new Set<string>();

/** Run (or join) one such attempt. Marked only when it is this one that runs. */
const runWithSavedSignIn = (acctId: string, attempt: () => Promise<void>): Promise<void> =>
  connectInFlight.run(acctId, () => {
    savedSignInInFlight.add(acctId);
    return attempt().finally(() => savedSignInInFlight.delete(acctId));
  });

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

/** Remember which accounts are to be added again, in the store and on disk. */
const keepAccountsToAdd = (rows: StoredAccount[], set: (partial: Partial<EmailStore>) => void): void => {
  saveAccountsToAdd(rows);
  set({ accountsToAdd: rows });
};

/** The store as `account` starts out in it (none: no account is left): its own settings, and no mail of the one shown before. */
const showingAccount = (account: StoredAccount | undefined): Partial<EmailStore> => {
  const smtpConfig = effectiveSmtpConfig(account);
  return {
    activeAccountId: account?.id ?? null,
    connected: false,
    imapConfig: account?.imapConfig ?? null,
    smtpConfig,
    smtpConfigured: !!smtpConfig,
    smtpConnected: false,
    folders: [],
    emails: [],
    selectedFolderId: null,
    selectedEmailId: null, viewAccountId: null,
    sectionData: {},
  };
};

/** The saved copy of whose settings are the current ones (keys older than the account list, read at start-up). */
const saveAsCurrent = (account: StoredAccount | undefined): void => {
  saveActiveAccountId(account?.id ?? null);
  if (account) saveCredentials(account.imapConfig); else clearCredentials();
  const smtpConfig = effectiveSmtpConfig(account);
  if (smtpConfig) saveSmtpCredentials(smtpConfig); else clearSmtpCredentials();
  saveSmtpConfigured(!!smtpConfig);
};

/** One reading of main's account list at a time: whoever asks meanwhile gets its result. */
const listReading = createSingleFlight<void>();
/** Main's list was read in this run, so an account it lacks is one the app does not have. */
let isMainsListRead = false;

/**
 * Accounts that may be missing from main's list for a moment and are left alone:
 * one being connected (an add writes its row at the end) or removed, and the one
 * that works on screen.
 */
const isInTransit = (get: () => EmailStore) => (accountId: string): boolean => {
  const { deletingAccountIds, connected, activeAccountId } = get();
  return connectInFlight.pending(accountId) !== undefined || deletingAccountIds.includes(accountId) || (connected && accountId === activeAccountId);
};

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
 * What the window shows for the account on screen once a connect of its own has
 * failed: not connected, and why when only the user can fix it. Anything else is
 * "Disconnected" with Reconnect, never the state of the account shown before.
 */
const notConnected = (error: unknown): Partial<EmailStore> => {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return {
    connected: false,
    connectionStatus: 'disconnected',
    idleActive: false,
    idleFolder: null,
    // Set only by a refused sign-in, never cleared here: a failure of another
    // kind says nothing about a password the server already rejected.
    ...(isSignInRefused(error) ? { needsReauth: true } : {}),
    ...(isSecurityRefusal(code) ? { connectionSecurityIssue: (error as Error).message, connectionSecurityCode: code } : {}),
  };
};

/** Hear main's sync progress for the account on screen. The old listener goes first, so they never pile up. */
const listenForSyncProgress = (get: () => EmailStore): void => {
  window.electronAPI.imap.removeSyncProgressListener();
  window.electronAPI.imap.onSyncProgress((status) => {
    get().handleSyncProgress(status);
  });
};

/** Why the account on screen cannot send, when main's answer does not say it. */
const NO_SENDING_PASSWORD = 'No password for sending is saved on this device. Enter it under “Edit sending”.';
const SENDING_NOT_CHECKED = 'Sending could not be checked just now. Try again in a moment.';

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
  automatic: boolean,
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
  const listedAtStart = get().accounts.some((a) => a.id === acctId);
  // The user moved to another account while this one was connecting. Its answer
  // then belongs to its own row alone: written to the shared fields, it showed
  // this account's name and mail over the other one, and pointed the window at
  // an account main had already left.
  const movedAway = () => {
    const active = get().activeAccountId;
    return active !== null && active !== acctId && active !== activeAtStart;
  };
  try {
    const result = automatic
      ? await window.electronAPI.imap.connect(connectConfig, acctId, { automatic: true })
      : await window.electronAPI.imap.connect(connectConfig, acctId);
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

      // Removed while it was connecting: nothing about it is written back.
      if (listedAtStart && !get().accounts.some((a) => a.id === acctId)) return;

      if (!movedAway()) {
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
      }

      // Persist the secret to the encrypted vault (keyed by account id), then
      // save the NON-secret config to localStorage (saveCredentials strips).
      // A refusal is kept for the banner, never ignored (vaultSecret).
      const adding = !get().accounts.some((a) => a.id === acctId);
      const saved = await vaultSecret(acctId, 'imap', connectConfig, adding, set, get);
      if (!movedAway()) saveCredentials(connectConfig, { vaulted: saved.status === 'saved' });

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
        // Added again after the app lost it: its name, colour and aliases are kept.
        ...(existing ? {} : choicesOf((get().accountsToAdd ?? []).find((row) => row.id === acctId))),
        id: acctId,
        email: config.username,
        imapConfig: connectConfig,
        smtpConfig: acctSmtpConfig,
        smtpConfigured: acctSmtpConfigured,
      };
      if ((get().accountsToAdd ?? []).some((row) => row.id === acctId)) keepAccountsToAdd(get().accountsToAdd.filter((row) => row.id !== acctId), set);
      // Asked again here, after the save above: the switch can land during it.
      // The account keeps (or, just added, gets) its row with the settings that
      // worked; everything below makes it the one on screen, which it is not.
      if (movedAway()) {
        set({ accounts: upsertAccount(get().accounts, account) });
        connectionLogger.info(`connect ${label}: connected after the user moved to another account — only its own row was updated`);
        return;
      }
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

      listenForSyncProgress(get);

      await get().loadFolders();
      if (movedAway()) return; // the account now on screen runs its own sync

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
      void get().syncEmails({ automatic: true }).catch((e) =>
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
      // A refused sign-in likewise, but only for the account on screen itself.
      // `settingsKept`: settings the user changed did not work, and the account
      // goes on with the ones it had. Nothing about it has changed: only the form
      // that asked says so.
      const refusal = Object.assign(new Error(result.error || 'Failed to connect'), { code: result.code, ...(result.settingsKept ? { settingsKept: true } : {}) });
      const active = get().activeAccountId;
      if (result.settingsKept) throw refusal;
      if ((isSecurityRefusal(result.code) && active === activeAtStart) || (isSignInRefused(refusal) && active === acctId)) {
        set(notConnected(refusal));
      }
      throw refusal;
    }
  } catch (error) {
    // Transient startup/connection failures self-heal via the main-process
    // reconnect ladder — log concisely (not a stack), and only what kind of
    // failure it was: its message can quote the server. The throw still
    // propagates so callers (manual connect) can react.
    // A refusal, settings that did not work and an account not added yet are not
    // tried again by the app.
    const code = (error as { code?: unknown } | null | undefined)?.code;
    const isTriedAgain = listedAtStart && !isSignInRefused(error) && !isSecurityRefusal(code) && !(error as { settingsKept?: boolean })?.settingsKept;
    connectionLogger.warn(`connect ${label} failed${isTriedAgain ? ' (reconnect will retry)' : ''}: ${answerCause(error)}`);
    throw error;
  }
}

/** The body of `reconnect()`: one real try for the account on screen, shown while it runs and when it ends. */
async function reconnectNow(
  imapConfig: NonNullable<EmailStore['imapConfig']>,
  acctId: string,
  set: (partial: Partial<EmailStore>) => void,
  get: () => EmailStore,
): Promise<void> {
  connectionLogger.info('reconnecting');
  set({ connectionStatus: 'reconnecting' });
  // A late answer is for the account it was asked for, not for the one the
  // user has switched to meanwhile.
  const startedFor = get().activeAccountId;
  const onScreen = () => get().activeAccountId === startedFor;

  const attempt = async (): Promise<void> => {
    // Main injects the vaulted password for this account (see doConnect).
    const result = await window.electronAPI.imap.connect(imapConfig, acctId);
    if (result.success) {
      connectionLogger.info('reconnected');
      if (!onScreen()) return;
      set({
        connected: true,
        connectionStatus: 'connected',
        showConnectedMessage: true,
        needsReauth: false,
        connectionSecurityIssue: null,
      });

      listenForSyncProgress(get);

      // Hide connected message after 5 seconds
      setTimeout(() => {
        set({ showConnectedMessage: false });
      }, 5000);

      // Reload folders
      await get().loadFolders();

      // Restart IDLE
      if (onScreen()) await get().startIdle('INBOX');
    } else {
      throw Object.assign(new Error(result.error || 'Reconnection failed'), { code: result.code });
    }
  };

  try {
    // Something may be dialling this account already: an automatic try leaves
    // "Disconnected" and its Reconnect button on screen. A second dial beside
    // it fights over one connection, so wait for it. Connected: done. A form's
    // attempt that failed: its answer. One with the saved sign-in that failed:
    // the user asked for a try of their own, so go on to that.
    for (let running = connectInFlight.pending(acctId); running; running = connectInFlight.pending(acctId)) {
      connectionLogger.info('reconnect: waiting for the attempt already running');
      const repeatsSavedSignIn = savedSignInInFlight.has(acctId);
      const connected = await running.then(() => true, (error: { settingsKept?: boolean } | undefined) => {
        // Changed settings that did not work say nothing about the saved ones.
        if (repeatsSavedSignIn || error?.settingsKept) return false;
        throw error;
      });
      if (!onScreen()) return;
      if (connected) {
        set({ connected: true, connectionStatus: 'connected', needsReauth: false });
        return;
      }
      // Whoever started it says first how it ended; then the screen is this one's.
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      if (!onScreen()) return;
      set({ connectionStatus: 'reconnecting' });
    }
    await runWithSavedSignIn(acctId, attempt);
  } catch (error) {
    connectionLogger.error(`reconnect failed: ${answerCause(error)}`);
    if (onScreen()) set(notConnected(error));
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
 *
 * A refused sign-in belongs to its account too, and moves with it: the account
 * left behind keeps it as its mark ("Password rejected" in the switcher), the
 * one brought on screen takes it from its mark, and every other one starts
 * without it. The flag used to stay, so a rejected password of one account was
 * asked for under another account's name.
 */
export function followActiveAccount(
  set: Parameters<SliceCreator<ConnectionSlice>>[0],
  get: () => EmailStore,
): Parameters<SliceCreator<ConnectionSlice>>[0] {
  return ((partial: Parameters<typeof set>[0], replace?: boolean) => {
    const left = get();
    const before = left?.activeAccountId ?? null;
    const leftRefused = left?.needsReauth === true && !left.connected;
    (set as (p: typeof partial, r?: boolean) => void)(partial, replace);
    const after = get()?.activeAccountId ?? null;
    if (after === before) return;
    setImageTrustAccount(after);
    const written = partial && typeof partial === 'object' ? partial : {};
    // A sync on its way is the account's left behind: its count of folders stood
    // under the new one, whose own first sync was skipped as "already syncing".
    const stale: Partial<EmailStore> = { syncing: false, syncingFolders: new Map(), syncStatus: null };
    if (!('connectionSecurityIssue' in written)) Object.assign(stale, { connectionSecurityIssue: null, connectionSecurityCode: null });
    if (!('smtpSecurityIssue' in written)) Object.assign(stale, { smtpSecurityIssue: null, smtpSecurityCode: null });
    if (!('smtpError' in written)) stale.smtpError = null;
    const marks = get()?.backgroundSecurityRefusals;
    if (!('needsReauth' in written)) stale.needsReauth = !!after && marks?.[after] === FAILURE_CODES.AUTH_REFUSED;
    const carried = before && leftRefused && get().accounts.some((a) => a.id === before) ? before : null;
    if (carried || (after && marks && after in marks)) {
      const next = { ...marks, ...(carried ? { [carried]: FAILURE_CODES.AUTH_REFUSED } : {}) };
      if (after) delete next[after];
      stale.backgroundSecurityRefusals = next;
    }
    (set as (p: Partial<EmailStore>) => void)(stale);
  }) as Parameters<SliceCreator<ConnectionSlice>>[0];
}

export const createConnectionSlice: SliceCreator<ConnectionSlice> = (set, get) => {
  // Main left an account out of the list it was sent: ask for its list, and go by that.
  listenForRefusedAccounts((refused) => {
    const inTransit = isInTransit(get);
    if (get().accounts.some((a) => refused.includes(a.id) && !inTransit(a.id))) void get().hydrateAccountsFromDb();
  });
  return connectionSlice(followActiveAccount(set, get), get);
};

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
  accountsToAdd: loadAccountsToAdd(),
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
  smtpError: null,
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

        listenForSyncProgress(get);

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

    const automatic = options?.automatic === true;
    let pending = connectInFlight.pending(acctId);
    if (pending && !automatic && savedSignInInFlight.has(acctId)) {
      connectionLogger.info(`connect ${accountLogLabel(acctId)}: waiting for the attempt with the saved sign-in`);
      const connected = await pending.then(() => true, () => false);
      // It got in, and nothing newly typed is left to try.
      if (connected && !config.password) return;
      pending = connectInFlight.pending(acctId);
    }
    if (pending) {
      connectionLogger.info(`connect ${accountLogLabel(acctId)} already in flight — joining it`);
      return pending;
    }

    const attempt = () => doConnect(acctId, config, automatic, set, get);
    return automatic ? runWithSavedSignIn(acctId, attempt) : connectInFlight.run(acctId, attempt);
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
    const imapConfig = settingsOnScreen(get());
    if (!imapConfig) {
      showActionNotice(NO_ACCOUNT_TO_CONNECT);
      return;
    }
    // Missing until now (the window's saved data was lost): the regular check needs them too.
    if (!get().imapConfig) set({ imapConfig });
    const acctId = connectAccountId(get().accounts, imapConfig.username, imapConfig.host);
    // "Reconnecting…" on screen is not a reason to do nothing: main's own next
    // try can be half a minute away. Pressed twice, it is one try.
    return reconnectsInFlight.run(acctId, () => reconnectNow(imapConfig, acctId, set, get));
  },

  handleDisconnection: (waitingForNetwork) => {
    const waiting = waitingForNetwork ?? get().connectionStatus === 'waiting';
    connectionLogger.info(waiting ? 'not connected: waiting for the network' : 'not connected');
    set({
      connected: false,
      connectionStatus: waiting ? 'waiting' : 'disconnected',
      idleActive: false,
      idleFolder: null,
      syncing: false,
    });
  },

  handleReconnection: () => {
    // Main's reconnect ladder self-healed; mirror the manual reconnect()
    // success path so the sidebar stops claiming "Server Disconnected".
    connectionLogger.info('main reconnected — restoring connection state');
    // The first connection of this run may be main's own (the server was down
    // when the app started): nothing has asked for the sync's progress then.
    listenForSyncProgress(get);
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
    // The sending fields of the store are the active account's: only write them
    // while the account this attempt was for is still active.
    const stillActive = () => [activeAccountId, acctId].includes(get().activeAccountId);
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
      if (stillActive() && !explicit) set({ smtpError: NO_SENDING_PASSWORD });
      throw new Error('No password is saved for sending from this account. Enter the password.');
    }

    // Main's fixed sentence for what went wrong; none when it did not answer.
    let refusal: string | undefined;
    let othersStillWork = false;
    try {
      connectionLogger.info(`SMTP connect${acctId ? ` ${accountLogLabel(acctId)}` : ''} to ${hostForLog(config.host)}`);
      const result = await window.electronAPI.smtp.connect(config, acctId ?? undefined);

      if (result.success) {
        // Store the SMTP secret in the encrypted vault; state/disk keep metadata
        // only. A refusal is kept for the banner, never ignored (vaultSecret).
        const saved = acctId ? await vaultSecret(acctId, 'smtp', config as Record<string, any>, false, set, get) : null;
        // Settings from a form have now worked: the account is set up for sending.
        // Marked here, where it is known which account they were for; the form can
        // be closed, or another account open, by the time the check ends.
        const setUp = explicit ? { smtpConfigured: true } : {};
        // Only while that account is still the one on screen: these fields, and
        // the row below, would otherwise give ANOTHER account this one's settings.
        if (stillActive()) {
          set({ smtpConnected: true, smtpConfig: config, smtpSecurityIssue: null, smtpError: null, ...setUp });
          if (explicit) saveSmtpConfigured(true);
          saveSmtpCredentials(config, { vaulted: saved?.status === 'saved' });
        }
        // Persist the SMTP config onto ITS account in the registry, so
        // switching away and back (or reconnecting) restores it from the DB
        // instead of re-prompting. connect() only stamps the account at
        // IMAP-connect time (before SMTP setup), so without this the entry
        // stays stale and selectAccount would wipe sending config.
        const { accounts } = get();
        const acct = accounts.find((a) => a.id === acctId);
        if (acct) set({ accounts: upsertAccount(accounts, { ...acct, smtpConfig: config, smtpDraft: undefined, ...setUp }) });
        connectionLogger.info('SMTP connected');
      } else {
        // The sending server would not encrypt (CASA M-5). Every caller but the
        // settings form swallows this error (startup, lazy send), so without
        // the flag mail just waits in the Outbox with no reason shown.
        // Settings the user tried in the form while others go on working are the
        // form's to answer for: nothing waits in the Outbox over them.
        othersStillWork = result.settingsKept === true;
        if (isSecurityRefusal(result.code) && !othersStillWork && stillActive()) set({ smtpSecurityIssue: result.error ?? null, smtpSecurityCode: result.code });
        refusal = result.error;
        // With its code: the log line below says which failure it was.
        throw Object.assign(new Error(result.error || 'Failed to connect to SMTP server'), { code: result.code });
      }
    } catch (error) {
      connectionLogger.error(`SMTP connect failed: ${answerCause(error)}`);
      // Settings tried in a form are not the saved ones: the form says what was
      // wrong with them. Main let go of its connection, unless it said it kept it.
      if (stillActive() && !othersStillWork) set({ smtpConnected: false, ...(explicit ? {} : { smtpError: refusal || SENDING_NOT_CHECKED }) });
      throw error;
    }
  },

  noteSendingConnected: (accountId) => {
    // The sending fields are those of the account on screen.
    if (accountId === get().activeAccountId) set({ smtpConnected: true, smtpError: null, smtpSecurityIssue: null });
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

  keepSmtpDraft: (accountId, config) => {
    const { accounts } = get();
    const acct = accounts.find((a) => a.id === accountId);
    // An account that sends already has settings to show: the ones that work.
    if (!acct || acct.smtpConfigured) return;
    set({ accounts: upsertAccount(accounts, { ...acct, smtpDraft: stripSecrets(config) }) });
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
    const patch: any = { smtpConnected: false, smtpConfigured: false, smtpConfig: null, smtpSecurityIssue: null, smtpError: null };
    if (acct) patch.accounts = upsertAccount(accounts, { ...acct, smtpConfigured: false, smtpConfig: null });
    set(patch);
    connectionLogger.info('SMTP removed for the active account');
  },

  updateAccount: (accountId, changes) => {
    const { accounts } = get();
    const acct = accounts.find((a) => a.id === accountId);
    if (!acct) return;
    // An empty name is kept as one: "the user wants none", not "unknown".
    const next = upsertAccount(accounts, {
      ...acct,
      ...changes,
      ...(changes.name === undefined ? {} : { name: changes.name.trim() }),
    });
    set({ accounts: next });
    // upsertAccount → normalizeAccount canonicalises the aliases (own address
    // first, trimmed, invalid dropped, deduped) and mirrors the list to
    // localStorage + the durable DB registry. An emptied alias list goes there
    // only when it is said whose it is (saveAccounts).
    if (changes.identities) saveAccounts(next, accountId);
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
        // It may be one main does not have (any more): then it stops being offered
        // as a mailbox. Not while a removal looks for the account to show next.
        if (accounts.some((a) => a.id === activeAccountId)) await get().hydrateAccountsFromDb();
        return false;
      }
    } catch (e) {
      connectionLogger.error(`setActive ${accountLogLabel(accountId)} failed: ${failureCause(e)}`);
    }

    // Make this account's credentials the "current" ones and reset the mailbox
    // view so the previous account's folders/emails don't linger. (The image
    // trust sources follow the `activeAccountId` set below — followActiveAccount.)
    // Its REAL sending config: OAuth accounts always send via their provider's
    // SMTP (derived, immune to the same-email crossing); password accounts use
    // their verified stored config. An unconfigured password account carries
    // none (not a stale/foreign one).
    saveAsCurrent(acct);
    const acctSmtpConfig = effectiveSmtpConfig(acct);
    const acctSmtpConfigured = !!acctSmtpConfig;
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
      selectedEmailId: null, viewAccountId: null,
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
    let live = false;
    try {
      const r = await window.electronAPI.imap.isConnected();
      live = !!(r?.success && r.data);
    } catch { /* fall through to a real connect */ }
    // From here on only while it is still the one on screen: the user can move
    // on to a third account during any of the waits.
    const onScreen = () => get().activeAccountId === accountId;
    if (!onScreen()) return true;
    if (live) {
      set({ connected: true, connectionStatus: 'connected', needsReauth: false });
      get().startIdle('INBOX').catch(() => {});
      // Light freshness pull — no teardown/reconnect.
      get().syncSingleFolder('INBOX').catch(() => {});
      return true;
    }

    // Not connected: nothing of the account shown before may stay ("Live" beside
    // an inbox that receives nothing). Main holds a sign-in the server already
    // refused, so this may be answered without asking the server again.
    set({ connected: false, connectionStatus: 'reconnecting', idleActive: false, idleFolder: null });
    get().connect(acct.imapConfig, { accountId, automatic: true }).catch((e) => {
      connectionLogger.error(`selectAccount: background connect ${accountLogLabel(accountId)} failed: ${answerCause(e)}`);
      if (onScreen()) set(notConnected(e));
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

    // All Inboxes lists the other accounts and goes on doing so: its rows are not
    // the previous account's. Dropped, it said "No messages" until the new
    // account had finished its first sync.
    const rowsStay = get().selectedVirtualFolder === ALL_INBOXES;
    const noRows = rowsStay ? {} : { emails: [], sectionData: {}, sectionScope: null };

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
      smtpError: get().smtpError,
      connectionSecurityCode: get().connectionSecurityCode ?? null,
      smtpSecurityCode: get().smtpSecurityCode ?? null,
      folders: get().folders,
      selectedFolderId: get().selectedFolderId,
      selectedEmailId: get().selectedEmailId,
      viewAccountId: get().viewAccountId,
      ...(rowsStay ? {} : { emails: get().emails, sectionData: get().sectionData, sectionScope: get().sectionScope }),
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
      selectedFolderId: null,
      selectedEmailId: null, viewAccountId: null,
      ...noRows,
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
        set({ ...prev, activeAccountId: null, connected: false, connectionStatus: 'disconnected', folders: [], selectedFolderId: null, selectedEmailId: null, viewAccountId: null, ...noRows });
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
  // Not once main's own list was read: main makes the same check, and one it
  // still lacks is an account the user removed, or one to be added again.
  reconcileOAuthAccounts: async () => {
    if (isMainsListRead) return;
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

  // Settle the in-memory registry with the DURABLE DB registry (the main-owned
  // accounts table — the source of truth). An account the DB knows about that the
  // local (localStorage-derived) registry is missing is added, so a lost or
  // corrupt localStorage can no longer make an account disappear: the DB was
  // mirrored while localStorage was still intact, and main also seeds it from its
  // own durable stores (oauth-accounts.json / imap-account.json). Existing
  // in-memory entries are kept as-is (they may carry live session config).
  //
  // An account the DB lacks is one main opens no mailbox for: its saved data was
  // restored from an older backup, or started anew. Kept here as an account, it
  // stood over another account's mail. It moves to `accountsToAdd`, and the account
  // on screen is one main has. Only a list that was READ says so: an unreadable one
  // answers `success: false`, and then nothing changes.
  //
  // Runs at startup, BEFORE reconcile/auto-connect, and again when main refuses
  // an account.
  hydrateAccountsFromDb: () => listReading.run('list', async () => {
    try {
      const api = window.electronAPI?.accounts;
      if (!api?.list) return;
      const res = await api.list();
      if (!res?.success || !Array.isArray(res.data)) return;
      const active = await Promise.resolve(api.getActive?.()).catch(() => null);
      const listed = res.data.filter((dto) => !!dto?.id);
      isMainsListRead = true;

      const before = get();
      const known = { accounts: before.accounts, accountsToAdd: before.accountsToAdd ?? [] };
      const { moved, accountsToAdd, ...sorted } = sortByMainsList(known, listed as StoredAccount[], isInTransit(get));
      if (moved.length) {
        connectionLogger.warn(`${moved.length} account(s) the app does not have any more were set aside, to be added again: ${moved.map((id) => accountLogLabel(id)).join(', ')}`);
      }

      // Names and aliases first: one side may have been missing the other's.
      const named = withSavedNamesAndAliases(sorted.accounts, listed);
      let { accounts } = named;
      let changed = named.changed || moved.length > 0;
      for (const dto of listed) {
        if (!dto.email) continue;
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
          identities: dto.identities,
        } as StoredAccount, accounts);
        accounts = upsertAccount(accounts, account);
        changed = true;
        connectionLogger.warn(`Hydrated account ${accountLogLabel(dto.id)} from the durable DB registry — it was missing locally`);
      }
      if (accountsToAdd.length !== known.accountsToAdd.length || moved.length) keepAccountsToAdd(accountsToAdd, set);

      // The account on screen: the one it was, else the one main has open, else the first.
      const had = (id: string | null | undefined) => accounts.find((a) => a.id === id);
      const shown = had(before.activeAccountId) ?? had(active?.success ? active.data : null) ?? accounts[0];
      const isAnother = (shown?.id ?? null) !== before.activeAccountId;
      if (!changed && !isAnother) return;
      // While the app starts, what follows here connects the account shown.
      // Later on nothing does, so the change is a switch like the user's own.
      const isStarting = before.checkingConnection;
      set({ accounts, ...(isAnother ? showingAccount(isStarting ? shown : undefined) : {}) });
      saveAccounts(accounts);
      // It may have been the last one in All Inboxes: another takes its place.
      const joins = moved.length ? accountForEmptyAllInboxes(accounts, get().deletingAccountIds) : null;
      if (joins) get().updateAccount(joins, { includeInUnified: true });
      if (!isAnother) return;
      saveAsCurrent(shown);
      if (!shown) return;
      // Main has to be on it before anything is read or connected for it.
      if (isStarting) await api.setActive?.(shown.id);
      else await get().selectAccount(shown.id);
    } catch (e) {
      connectionLogger.warn(`hydrateAccountsFromDb failed: ${failureCause(e)}`);
    }
  }),

  removeAccountToAdd: async (accountId) => {
    // The same wipe as a removal: nothing but its files and saved sign-in is left of it.
    const answer = await window.electronAPI.accounts.remove(accountId);
    if (answer?.success === false) throw new Error(answer.error || 'The account could not be removed. Try again.');
    keepAccountsToAdd(get().accountsToAdd.filter((row) => row.id !== accountId), set);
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
      set({ accounts: remaining });
      // It may have been the last one in All Inboxes: another takes its place.
      const joins = accountForEmptyAllInboxes(remaining, get().deletingAccountIds);
      if (joins) get().updateAccount(joins, { includeInUnified: true });
      if (accountId === get().activeAccountId) {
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
          set(showingAccount(undefined));
        }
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
