/**
 * Multi-account IPC.
 *
 * `accounts:setActive` flips the main-process "current account" pointer so all
 * the existing storage/sync/SMTP accessors resolve the chosen account, lazily
 * creating that account's runtime (its own DB) on first use and re-pointing the
 * outbox at it. The renderer then drives connect/sync through the existing IPC.
 *
 * `accounts:unifiedSection` / `accounts:unifiedInbox` / `accounts:unreadSummary`
 * fan a READ across accounts for the unified "All Inboxes" view + per-account
 * badges. They read each
 * account's own SQLite DB (no IMAP connection needed) and never mutate anything.
 * Each id goes through `ensureAccountRuntime`, which opens only accounts the
 * registry lists: a stale id is an account that could not be read, never a new
 * blank DB.
 *
 * DB ownership is deterministic (see ensureAccountRuntime): the persisted PRIMARY
 * account owns the legacy `sarvinbox.db`; every other account gets its own
 * `sarvinbox-<id>.db`. This holds across restarts even when a secondary account
 * is active on launch, so no account can grab the primary's database.
 */
import type { EmailRecord, SearchQuery, SearchRange, ViewFilter } from '@sarvinbox/core';
import { accountLogLabel, createLogger, errorDiagnostic, failureCause, findInboxFolder, redactAccountIds } from '@sarvinbox/core';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';

import { isManagedAppSettingKey } from '../../src/config/managed-app-settings';
import { hasVerifiedAccount, settleVerifiedAccount, takeVerifiedAccount } from '../services/account-add-proof';
import { accountRemovalImpact } from '../services/account-removal-impact';
import type { AccountRevocation } from '../services/account-revocation';
import { AccountUnavailableError } from '../services/account-target';
import {
  clearAccountRemoved,
  forgetRekeyedAliases,
  isRegisteredAccountId,
  listRegistryAccounts,
  markAccountRemoved,
  oauthIdentityOf,
  readAccountAliases,
  readRegistryAccounts,
  readRegistryActiveAccountId,
  upsertRegistryAccounts,
  removeRegistryAccount,
  getRegistryActiveAccountId,
  setRegistryActiveAccountId,
  writeRegistryActiveAccountId,
  getAllAppSettings,
  writeAppSetting,
  type RegistryAccount,
} from '../services/accounts-registry';
import { ensureAccountRuntime, loadPrimaryAccountId, savePrimaryAccountId, clearPrimaryAccountId, accountInboxUnread, rekeyAccount, deleteAccountData, legacyDbExists, cleanupOrphanedAccountDbs, keptAttachmentFolders, quiesceAccountRuntime } from '../services/accounts-runtime';
import { peekAntivirusScanService } from '../services/antivirus-scan-service';
import { cleanupOrphanedAttachmentStores, removeAllCachedAttachments } from '../services/attachment-cache';
import { clearUnscannedWarningPreference } from '../services/attachment-warning-preferences';
import { backupCoreDb, backupCoreDbSoon } from '../services/core-db';
import { clearEmailContentData } from '../services/email-content-cookies';
import { remindAboutMailbox } from '../services/mailbox-recovery';
import { signOutGrantUnlessInUse } from '../services/oauth-grant-sign-out';
import { rebindOutboxStorage } from '../services/outbox-service';
import { noteAppSettingChanged } from '../services/reputation-service';
import { resolveSearchPlace, sharedSearchRange } from '../services/search-place';
import { unifiedCategoryCounts, unifiedCategoryPage, unifiedSectionCounts, unifiedSectionPage } from '../services/unified-inbox';
import { disablePipelineAIIfProviderRemoved } from '../services/unified-pipeline-service';
import { setCurrentAccount, hasAccountRuntime, getCurrentAccountId } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';
import { pageThreadMatches } from '../utils/thread-page';

const logger = createLogger('accounts-handlers');

/** What the window says when no account of All Inboxes could be read. */
const ALL_INBOXES_UNREADABLE = 'Could not load All Inboxes.';
const CATEGORY_COUNTS_UNREADABLE = 'Could not count the emails in each category.';

/**
 * An account as the window reads it, with its send-as aliases, so a window that
 * lost its own copy gets them back. One whose aliases cannot be read has no
 * `identities` at all, which is not the same as having none.
 */
function withAliases(account: RegistryAccount): RegistryAccount {
  try {
    return { ...account, identities: readAccountAliases(account.id) };
  } catch (error) {
    logger.warn(`[Accounts] the send-as addresses of ${accountLogLabel(account.id)} could not be read:`, errorDiagnostic(error));
    return account;
  }
}

/**
 * The account a verified ADD activated before its registry row existed — kept
 * so the runtime that activation opened is closed if the add is abandoned
 * (rolled back, or replaced by another add) instead of lingering as an open,
 * unlisted database with a sync engine nobody closes.
 */
let addingAccountId: string | null = null;

/** Close the runtime an abandoned add left open. Best-effort; never throws. */
async function closeAbandonedAdd(nowActive: string): Promise<void> {
  const pending = addingAccountId;
  if (!pending || pending === nowActive) return;
  try {
    // Completed: its registry row landed (the add's connect succeeded).
    if (isRegisteredAccountId(pending)) {
      addingAccountId = null;
      return;
    }
  } catch {
    return; // could not find out — never close an account on a guess
  }
  addingAccountId = null;
  try {
    await quiesceAccountRuntime(pending, 'abandoned add');
    logger.info('[Accounts] closed the runtime of an abandoned add', accountLogLabel(pending));
  } catch (error) {
    logger.warn('[Accounts] closing an abandoned add failed:', errorDiagnostic(error));
  }
}

/**
 * Put main back where a failed `accounts:setActive` found it: the active
 * pointer, the persisted pointer, the outbox, a legacy adopt that opened
 * nothing, and the runtime a failed ADD opened. Each step is best-effort and
 * logged; none throws.
 */
async function undoActivation(step: {
  accountId: string;
  previousId: string | null;
  previousPersisted: string | null;
  adding: boolean;
  adopted: boolean;
  opened: boolean;
  pointed: boolean;
  persisted: boolean;
}): Promise<void> {
  if (step.pointed) {
    setCurrentAccount(step.previousId);
    try { rebindOutboxStorage(); } catch (error) {
      logger.warn('[Accounts] restoring the outbox after a failed switch failed:', errorDiagnostic(error));
    }
  }
  if (step.persisted) {
    try { setRegistryActiveAccountId(step.previousPersisted); } catch (error) {
      logger.warn('[Accounts] restoring the persisted active account failed:', errorDiagnostic(error));
    }
  }
  // An adopt whose runtime never opened: nothing claimed sarvinbox.db for this
  // account, so the decision is undone. (One that did open keeps it — the file
  // is now this account's open database.)
  if (step.adopted && !step.opened) {
    try { clearPrimaryAccountId(); } catch (error) {
      logger.warn('[Accounts] undoing the legacy adopt failed:', errorDiagnostic(error));
    }
  }
  if (step.adding && step.opened) {
    try { await quiesceAccountRuntime(step.accountId, 'failed add'); } catch (error) {
      logger.warn('[Accounts] closing a failed add failed:', errorDiagnostic(error));
    }
  }
}

export function registerAccountsHandlers(): void {
  // ===== Durable accounts registry (DB-backed source of truth) =============
  // The account list + active pointer live in an encrypted main-process DB
  // (accounts-registry) so they survive a lost/corrupt renderer localStorage.
  // The renderer HYDRATES from `accounts:list` on startup and MIRRORS every
  // change back via `accounts:save`, keeping the DB complete.

  // Full account list (secrets excluded) — the renderer merges these into its
  // in-memory registry so an account the DB knows about is never lost, and sets
  // aside the ones this list lacks. So it is read with the THROWING reader: a
  // list that could not be read must answer `success: false`, never "no accounts".
  ipcMain.handle('accounts:list', async () => {
    try {
      return { success: true, data: readRegistryAccounts().map(withAliases) };
    } catch (error) {
      return ipcFailure('accounts:list', error, 'Could not load your accounts.');
    }
  });

  // Mirror the renderer's registry snapshot into the DB (upsert-only — a
  // transiently-empty snapshot can never wipe the durable list). Removal is
  // explicit via accounts:remove.
  //
  // Existing accounts are updated freely — except the mailbox they name (its
  // address, user name and incoming server stay as recorded; another server is
  // another account). A NEW id is written only for an account main saw sign in
  // (account-add-proof: the add's probe, used by its activation), and writing
  // its row spends that proof. Without this the window could list any id here, and every gate that
  // trusts the registry — accounts:setActive first — would then treat it as
  // configured and open (create) a database for it.
  //
  // `success: false` when the write failed or any row was left out; the rows
  // that were admitted are written either way. `refused` names the ones left
  // out: the window stops showing them as accounts and asks to add them again.
  ipcMain.handle('accounts:save', async (_event, accounts: RegistryAccount[]) => {
    try {
      const couldNotSend = new Set(readRegistryAccounts().filter((a) => !a.smtpConfigured).map((a) => a.id));
      const { added, refused } = upsertRegistryAccounts(accounts ?? [], (id) => hasVerifiedAccount(id));
      for (const id of added) settleVerifiedAccount(id);
      // The copy made at the start of this run does not have the new account, or not
      // how it sends: a core DB damaged before the next start would come back so.
      if (added.length || accounts?.some((a) => a?.smtpConfigured && couldNotSend.has(a.id))) backupCoreDbSoon();
      if (refused.length) {
        return { success: false, error: 'An account that has not signed in was not saved. Add it again.', refused };
      }
      return { success: true };
    } catch (error) {
      logger.error('[Accounts] save failed:', errorDiagnostic(error));
      return { success: false, error: 'The account list could not be saved.' };
    }
  });

  // The persisted active-account id (used by the renderer to resolve which
  // account to show when localStorage lost its pointer).
  ipcMain.handle('accounts:getActive', async () => {
    try {
      return { success: true, data: getRegistryActiveAccountId() };
    } catch (error) {
      return ipcFailure('accounts:getActive', error, 'Could not read which account is active.');
    }
  });

  // Lightweight active-pointer persist (NO runtime side effects — unlike
  // accounts:setActive which also spins up the account's runtime). Used by the
  // renderer whenever it changes the active account locally.
  // Answers `success: false` when the pointer could not be stored.
  ipcMain.handle('accounts:setActivePointer', async (_event, accountId: string | null) => {
    try {
      writeRegistryActiveAccountId(accountId ?? null);
      return { success: true };
    } catch (error) {
      logger.warn('[Accounts] storing the active-account pointer failed:', errorDiagnostic(error));
      return { success: false, error: 'The active account could not be saved.' };
    }
  });

  // ===== Global app settings (durable mirror of localStorage) =============
  // SYNCHRONOUS boot read: the renderer restores managed settings into
  // localStorage in its earliest bootstrap, BEFORE any module reads them, so
  // every existing synchronous settings reader keeps working. Registered as a
  // sync channel (sendSync) so it resolves inline during that bootstrap.
  ipcMain.on('appSettings:getAllSync', (event) => {
    try {
      event.returnValue = getAllAppSettings();
    } catch (error) {
      logger.error('[Settings] getAllSync failed:', errorDiagnostic(error));
      event.returnValue = {};
    }
  });

  // At the next start the window's own copy of a setting wins over the one
  // stored here, and Chromium writes that copy to disk seconds later: after a
  // crash in between, the old value came back over the new one. So it is told
  // to write now. The setting is stored either way: a flush that fails is not
  // a setting that was not saved.
  const flushWindowCopy = (event: IpcMainInvokeEvent): void => {
    try {
      event.sender.session.flushStorageData();
    } catch (error) {
      logger.warn("[Settings] could not write the window's copy of a setting to disk at once:", errorDiagnostic(error));
    }
  };

  // Async mirror of a localStorage write (fire-and-forget from the renderer).
  // `success: false` when the setting was not stored (the throwing writer):
  // the window's copy is then the only one until it is written again.
  // Only the settings the window keeps here (MANAGED_APP_SETTING_KEYS, the
  // list its bootstrap mirrors) and only a text value: any other key — one
  // main writes itself, such as the default-app prompt choice — is refused
  // before the store is touched (CASA 3.1.4).
  ipcMain.handle('appSettings:set', async (event, key: unknown, value: unknown) => {
    if (!isManagedAppSettingKey(key) || typeof value !== 'string') {
      logger.warn('[Settings] refused a setting the app does not keep (or a value that is not text)');
      return { success: false, error: 'The setting could not be saved.' };
    }
    try {
      writeAppSetting(key, value);
      // The blocklist stage is built from this blob; without this a zone the
      // user just added would not be queried until the next app start.
      noteAppSettingChanged(key);
      flushWindowCopy(event);
      return { success: true };
    } catch (error) {
      logger.warn('[Settings] storing a setting failed:', errorDiagnostic(error));
      return { success: false, error: 'The setting could not be saved.' };
    }
  });

  // Async mirror of a localStorage.removeItem. `success: false` when the stored
  // copy could not be deleted. The same keys as appSettings:set, and no other.
  ipcMain.handle('appSettings:delete', async (event, key: unknown) => {
    if (!isManagedAppSettingKey(key)) {
      logger.warn('[Settings] refused to delete a setting the app does not keep');
      return { success: false, error: 'The setting could not be deleted.' };
    }
    try {
      writeAppSetting(key, null);
      noteAppSettingChanged(key);
      flushWindowCopy(event);
      return { success: true };
    } catch (error) {
      logger.warn('[Settings] deleting a setting failed:', errorDiagnostic(error));
      return { success: false, error: 'The setting could not be deleted.' };
    }
  });

  // One-time account-id canonicalization: migrate every main-process store
  // keyed by a legacy id (DB file, vault, primary pointer, in-memory runtime)
  // to the canonical `acct-<email>--<host>` id. Renderer-driven + idempotent.
  // Main checks the change itself (rekeyAccount → rekeySourceAccount): `oldId`
  // must be configured and `newId` exactly the id main derives from its saved
  // address and server, not already another account's. A refusal changes
  // nothing and answers `success: false`; the window keeps the old id.
  ipcMain.handle('accounts:rekey', async (_event, oldId: string, newId: string) => {
    try {
      if (!oldId || !newId || typeof oldId !== 'string' || typeof newId !== 'string') {
        return { success: false, error: 'oldId + newId required' };
      }
      await rekeyAccount(oldId, newId);
      if (oldId !== newId) forgetRekeyedAliases(oldId);
      return { success: true };
    } catch (error) {
      // A refusal (rekeySourceAccount / rekeyAccount) is a UserFacingError and
      // keeps its sentence; anything else reads as the fallback.
      return ipcFailure(`accounts:rekey ${accountLogLabel(oldId)}`, error, 'The account could not be updated.');
    }
  });

  // What a removal would delete, for the dialog that asks. Reads only.
  ipcMain.handle('accounts:removalImpact', async (_event, accountId: string) => {
    try {
      return { success: true, data: await accountRemovalImpact(accountId) };
    } catch (error) {
      return ipcFailure('accounts:removalImpact', error, 'Could not check what removing this account deletes.');
    }
  });

  // Permanently wipe a removed account's local data: its DB (the legacy
  // sarvinbox.db if it was the primary, else its per-id file), in-memory
  // runtime, and vaulted secrets. Caller must have switched the active account
  // away first. Idempotent.
  ipcMain.handle('accounts:remove', async (_event, accountId: string) => {
    try {
      if (!accountId) return { success: false, error: 'No accountId provided' };
      // Read BEFORE the registry row is dropped: it is the only record of which
      // OAuth grant this mailbox used.
      const removedOAuth = oauthIdentityOf(listRegistryAccounts().find((a) => a.id === accountId));
      // Clear before deleting data so a re-added account never inherits a
      // remembered warning choice. An unreadable preference store stops removal.
      clearUnscannedWarningPreference(accountId);
      await peekAntivirusScanService()?.onAccountRemoved(accountId);
      // Whether this removal can empty the registry — read with the THROWING
      // reader, so "could not read it" never looks like "it was the last one".
      let wasRegistered = false;
      try { wasRegistered = readRegistryAccounts().some((a) => a.id === accountId); } catch { /* stays false */ }
      // Tombstoned FIRST, before any data goes: the window keeps the account in
      // its list until this handler returns (the revocation wait below), and a
      // snapshot it mirrors meanwhile must not write the row straight back. The
      // removed-account list is read and written loudly, so a core DB that cannot
      // be read or written stops the removal here, with the account whole —
      // like the warning-preference store above — instead of after its data is
      // gone, or by writing a list that drops every other removal.
      markAccountRemoved(accountId);
      await deleteAccountData(accountId);
      // Drop it from the durable registry too, so it doesn't reappear on the
      // next hydrate/seed.
      removeRegistryAccount(accountId);

      // Now the registry is authoritative (we just dropped this account from it),
      // so sweep EVERY leftover DB that doesn't belong to a still-existing account
      // — this account's data in ANY naming scheme (current hashed, legacy raw
      // `sarvinbox-acct-*.db`, oldest plaintext `acct-*`) PLUS historical orphans
      // from since-removed/rekeyed identities. `keepAccountIds` (the remaining
      // registry) is the safety: a live/background account's DB is NEVER touched.
      // `staleAfterMs: 0` disables the mtime guard — deliberate here, and exactly
      // why the keep-set must be REAL: with no staleness fallback, a registry read
      // that failed and answered `[]` would nuke every remaining mailbox on the
      // spot. `readRegistryAccounts` throws instead, and the sweep itself refuses
      // to act on an empty keep-set. Best-effort.
      let keepAccountIds: string[] | null = null;
      try {
        keepAccountIds = readRegistryAccounts().map((a) => a.id);
        const removed = cleanupOrphanedAccountDbs({ keepAccountIds, staleAfterMs: 0 });
        if (removed.length) logger.info(`[Accounts] removal swept ${removed.length} orphan file(s):`, redactAccountIds(removed.join(', ')));
      } catch (e) {
        logger.warn('[Accounts] orphan DB sweep after removal failed or was skipped:', failureCause(e));
      }
      // Cached attachments (CASA M-7): this account's folder went with its data;
      // sweep orphans with the same keep-set — only when the registry was read.
      // When this removal emptied a registry that just held it, nothing cached
      // belongs to anyone, including the plaintext cache of older builds, which
      // names no account.
      if (keepAccountIds) {
        try {
          const keepFolders = keptAttachmentFolders();
          if (keepAccountIds.length) await cleanupOrphanedAttachmentStores(keepAccountIds, { staleAfterMs: 0, keepFolders });
          else if (wasRegistered && !keepFolders.length) await removeAllCachedAttachments();
        } catch (e) {
          logger.warn('[Accounts] attachment cleanup after removal failed:', failureCause(e));
        }
      }

      // The removed account may have been the OAuth session powering the AI/LLM
      // (Sarv is both mailbox AND LLM). If so, its token is gone and every
      // categorization would now throw "No OAuth account" forever — disable AI
      // cleanly and surface it instead. Best-effort; no-op for API-key providers
      // or when the provider account is still present.
      // Sign the removed mailbox's OAuth grant out: delete its tokens and revoke
      // it at the provider. Any removed account, not just the active one — the
      // renderer used to do this only for the active account, leaving a removed
      // background account's refresh token on disk and its grant live.
      // Skipped when another mailbox still uses the same grant ('skipped'), and
      // kept when the registry can't be read ('unchecked': unknown ≠ unused,
      // never revoke on a guess). The window says so for 'unchecked': the
      // sign-in is still live on this device and the removed account was its
      // only entry in Settings, so the notice is how the user can still end it.
      // The local token delete is awaited first (the AI revalidation below must
      // see the grant gone). The network revocation is then waited for, at most
      // REVOCATION_WAIT_MS, so the UI can say whether it worked (CASA I-6) —
      // offline or slow, removal still succeeds and reports 'failed'. The same
      // path ends a Sarv sign-in when its AI provider is removed (oauth:signOut).
      let revocation: AccountRevocation | undefined;
      let pendingRevocation: Promise<AccountRevocation> | undefined;
      if (removedOAuth) {
        const ending = await signOutGrantUnlessInUse(removedOAuth, 'account removal');
        if ('kept' in ending) revocation = ending.kept === 'unreadable' ? 'unchecked' : 'skipped';
        else pendingRevocation = ending.revocation;
      }

      try { await disablePipelineAIIfProviderRemoved(); }
      catch (e) { logger.warn('[Accounts] AI provider revalidation after removal failed:', failureCause(e)); }

      // The backups of the core DB still list this account and hold its sign-in:
      // restored, they would bring it back. Renewed now, while the tokens are gone.
      backupCoreDb({ forgetOlder: true });

      // Cookies and cached images that remote content in its mail left (CASA
      // 6.6.1). One jar and one cache serve every account, so both are cleared
      // whole; nothing in the app relies on them (see email-content-cookies.ts).
      // Last on purpose. With the registry row already gone, a token still on disk
      // recreates the account on the next launch (seedAccountRegistryFromDurableStores),
      // so a session store that is slow, or never answers, must not stand between
      // the removal and the sign-out above. Waited for alongside the revocation, so
      // the two cost one bound, not two. Both are bounded and neither rejects.
      const [settled] = await Promise.all([pendingRevocation, clearEmailContentData()]);
      if (settled) revocation = settled;
      return revocation ? { success: true, revocation } : { success: true };
    } catch (error) {
      return ipcFailure(`accounts:remove ${accountLogLabel(accountId)}`, error, 'The account could not be removed. Try again.');
    }
  });

  // `options.adding`: the renderer is ADDING this account (addAccount). Only then
  // may the id be one the registry does not list yet — the add flow points main
  // at the new account before its first connect, and the registry row is written
  // once that connect succeeds — and only when main itself saw that account sign
  // in (a successful imap:probeCredentials, account-add-proof): one activation
  // per proof, within its window. Every other activation (a switch, startup, an
  // add's rollback) must name a configured account: otherwise a stale id (a
  // removed account the renderer still remembers) re-created a blank mailbox and
  // made it the active one.
  //
  // TRANSACTIONAL: `success: false` means main is exactly where it was. The
  // runtime is opened BEFORE the pointer moves (a runtime that cannot be opened
  // is a failure, never an empty active slot), and anything that fails after the
  // pointer moved puts back the previous pointer, persisted pointer and outbox.
  // The renderer relies on that: it keeps showing the previous account.
  ipcMain.handle('accounts:setActive', async (_event, accountId: string, options?: { adding?: boolean }) => {
    if (!accountId || typeof accountId !== 'string') return { success: false, error: 'No accountId provided' };
    if (getCurrentAccountId() === accountId && hasAccountRuntime(accountId)) {
      return { success: true };
    }

    const previousId = getCurrentAccountId();
    let previousPersisted: string | null = null;
    let adding = false;
    let adopted = false;
    let opened = false;
    let pointed = false;
    let persisted = false;
    try {
      // One registry read decides; an unreadable registry throws: refused.
      const registered = isRegisteredAccountId(accountId);
      if (!registered) {
        if (options?.adding !== true) {
          logger.warn('[Accounts] setActive refused: not a configured account', accountLogLabel(accountId));
          return { success: false, error: 'That account is not configured.' };
        }
        if (!takeVerifiedAccount(accountId)) {
          logger.warn('[Accounts] setActive refused: an add with no sign-in proof', accountLogLabel(accountId));
          return { success: false, error: 'This account has not signed in yet. Check its details and add it again.' };
        }
        adding = true;
      }
      // Read loudly: the undo below writes it back, and a pointer that could
      // not be read must not be restored as "none".
      previousPersisted = readRegistryActiveAccountId();

      // NOTE: we deliberately do NOT disconnect the previous account's engine on
      // switch. Tearing it down made switching BACK slow (full reconnect →
      // "Connecting…"). Background connections stay alive for instant switching;
      // the sync-handlers active-engine guard keeps a background account's
      // connection events from touching the shared UI status.

      // LEGACY ONLY: adopt the existing sarvinbox.db for the first account that
      // activates AND only when that file already exists. A fresh install has no
      // sarvinbox.db, so no primary is set and every account uses its per-id DB.
      // Never for an account being ADDED: a new account must not take over an
      // existing install's mailbox. (With no primary recorded and the legacy file
      // present, ensureAccountRuntime then refuses to guess, and the add fails.)
      if (registered && !loadPrimaryAccountId() && legacyDbExists()) {
        savePrimaryAccountId(accountId);
        adopted = true;
      }

      // Open first (claims the startup sarvinbox.db for the primary; opens
      // sarvinbox-<id>.db otherwise), point second. The membership was decided
      // above, so the registry is not read again.
      if (!hasAccountRuntime(accountId)) {
        let runtime: Awaited<ReturnType<typeof ensureAccountRuntime>> = null;
        try {
          runtime = await ensureAccountRuntime(accountId, { registryChecked: true });
        } finally {
          // Refused or thrown: when the file is why, the user is told so again.
          if (!runtime) remindAboutMailbox(accountId);
        }
        if (!runtime) throw new AccountUnavailableError('That account could not be opened right now. Try again in a moment.');
        opened = true;
      }
      setCurrentAccount(accountId);
      pointed = true;

      // Persist the active pointer durably so main can auto-activate this
      // account on the next launch without waiting on the renderer.
      persisted = true;
      setRegistryActiveAccountId(accountId);

      // Drain/send from the now-active account's outbox.
      rebindOutboxStorage();

      // Being added again after a removal: its registry row may be written now.
      if (adding) clearAccountRemoved(accountId);
    } catch (error) {
      // The one line: the previous account stays active.
      await undoActivation({ accountId, previousId, previousPersisted, adding, adopted, opened, pointed, persisted });
      return ipcFailure(`accounts:setActive ${accountLogLabel(accountId)}`, error, 'Could not switch to that account. Try again.');
    }

    // An add that was abandoned (rolled back, or replaced by another add) leaves
    // a runtime open for an account nobody listed: close it. After the switch,
    // so it can never be the account now active.
    await closeAbandonedAdd(accountId);
    if (adding) addingAccountId = accountId;
    return { success: true };
  });

  // The sections of All Inboxes: the twins of `emails:listBySection` and
  // `emails:sectionCounts` for the INBOX of several accounts (services/unified-inbox).
  ipcMain.handle('accounts:unifiedSection', async (
    _event, opts: { accountIds: string[]; filter: string; limit?: number; offset?: number; viewFilter?: ViewFilter },
  ) => {
    try {
      const page = await unifiedSectionPage({ ...opts, accountIds: opts?.accountIds ?? [] });
      return page ? { success: true, ...page } : { success: false, error: ALL_INBOXES_UNREADABLE };
    } catch (error) {
      return ipcFailure('accounts:unifiedSection', error, ALL_INBOXES_UNREADABLE);
    }
  });

  ipcMain.handle('accounts:unifiedSectionCounts', async (
    _event, opts: { accountIds: string[]; filters: string[]; viewFilter?: ViewFilter },
  ) => {
    try {
      const counts = await unifiedSectionCounts({ ...opts, accountIds: opts?.accountIds ?? [] });
      return counts ? { success: true, ...counts } : { success: false, error: ALL_INBOXES_UNREADABLE };
    } catch (error) {
      return ipcFailure('accounts:unifiedSectionCounts', error, ALL_INBOXES_UNREADABLE);
    }
  });

  // One AI category across the accounts' INBOXes, newest first (services/unified-inbox).
  ipcMain.handle(
    'accounts:unifiedInbox',
    async (_event, opts: { accountIds: string[]; limit?: number; offset?: number; filter?: ViewFilter; aiCategory?: string }) => {
      try {
        const page = await unifiedCategoryPage({ ...opts, accountIds: opts?.accountIds ?? [] });
        if (!page) return { success: false, error: ALL_INBOXES_UNREADABLE };
        const { data, failedAccountIds } = page;
        return { success: true, data, ...(failedAccountIds.length > 0 ? { failedAccountIds } : {}) };
      } catch (error) {
        return ipcFailure('accounts:unifiedInbox', error, ALL_INBOXES_UNREADABLE);
      }
    },
  );

  // The numbers on the category tabs of All Inboxes: the sum of the accounts'
  // INBOXes, not the account on screen. With no account readable there is no
  // number to show, which is not zero.
  ipcMain.handle('accounts:unifiedCategoryCounts', async (_event, accountIds: string[], mode: 'unread' | 'total' = 'unread') => {
    try {
      const counts = await unifiedCategoryCounts(accountIds ?? [], mode);
      return counts ? { success: true, data: counts.data } : { success: false, error: CATEGORY_COUNTS_UNREADABLE };
    } catch (error) {
      return ipcFailure('accounts:unifiedCategoryCounts', error, CATEGORY_COUNTS_UNREADABLE);
    }
  });

  // Full-text/structured search across EVERY opted-in account's INBOX, so a search
  // run from "All Inboxes" respects that view (spans all accounts) instead of only
  // the active one. Each account is searched in its own DB and results are tagged
  // with accountId (for the per-account color) and merged newest-first.
  ipcMain.handle('accounts:unifiedSearch', async (_event, opts: { accountIds: string[]; searchQuery: Record<string, any>; limit?: number; offset?: number }) => {
    try {
      const accountIds = opts?.accountIds ?? [];
      const sq = opts?.searchQuery ?? {};
      const limit = Math.max(1, Math.min(opts?.limit ?? 100, 500));
      const offset = Math.max(0, opts?.offset ?? 0);
      // Over-fetch offset+limit per account, merge, then slice the page — same
      // pattern as unifiedInbox, so paging never drops a row at the merge boundary.
      const fetchPerAccount = offset + limit;
      const perAccount = await Promise.all(
        accountIds.map(async (accountId): Promise<{ emails: EmailRecord[]; total: number; range?: SearchRange; failed?: string }> => {
          try {
            const rt = await ensureAccountRuntime(accountId);
            if (!rt?.storage) return { emails: [], total: 0, failed: accountId };
            const inbox = findInboxFolder(await rt.storage.getFolders());
            if (!inbox) return { emails: [], total: 0 };
            // Each account resolves in:, label: and `me` to its own folders and labels.
            const { filter: place, range } = await resolveSearchPlace(rt.storage, sq, inbox);
            if (!place) return { emails: [], total: 0, range };
            const query: SearchQuery = {
              query: sq.textQuery || '',
              collapseThreads: true,
              ...place,
              aiCategory: sq.aiCategory,
              noCategory: sq.noCategory,
              subject: sq.subject,
              hasAttachments: sq.hasAttachments, isUnread: sq.isUnread, isFlagged: sq.isFlagged,
              dateFrom: sq.dateFrom, dateTo: sq.dateTo,
              doesntHave: sq.doesntHave,
              sizeMin: sq.sizeMin, sizeMax: sq.sizeMax, cc: sq.cc,
              limit: fetchPerAccount, offset: 0,
              // The merged view orders by date, so each account must expose
              // the same leading thread window before the global page is cut.
              sortBy: 'date', sortOrder: 'desc',
            };
            const [emails, total] = await Promise.all([
              rt.storage.searchEmails(query),
              rt.storage.searchEmailsCount(query),
            ]);
            return { emails: emails.map((e) => ({ ...e, accountId })), total, range };
          } catch (e) {
            // Class and code only: a search error can name the query's words.
            logger.warn('[Accounts] unifiedSearch: skipping account', accountLogLabel(accountId), errorDiagnostic(e));
            return { emails: [], total: 0, failed: accountId };
          }
        }),
      );
      // An account that could not be searched is not an account without a match:
      // the window names it, and with none searched at all the search failed.
      const failedAccountIds = perAccount.flatMap((account) => account.failed ?? []);
      if (failedAccountIds.length > 0 && failedAccountIds.length === accountIds.length) {
        return { success: false, error: 'Could not search All Inboxes.' };
      }
      const merged = pageThreadMatches(perAccount.flatMap((account) => account.emails), limit, offset);
      const total = perAccount.reduce((sum, account) => sum + account.total, 0);
      const range = sharedSearchRange(perAccount.flatMap((account) => account.range ?? []));
      return { success: true, data: merged, total, range, ...(failedAccountIds.length > 0 ? { failedAccountIds } : {}) };
    } catch (error) {
      return ipcFailure('accounts:unifiedSearch', error, 'Could not search All Inboxes.');
    }
  });

  // Per-account INBOX unread (distinct-thread count) for the "All Inboxes" badge
  // and account switcher — the SAME unit/scope as the inbox list, so the numbers
  // match what the user sees (see accountInboxUnread). Reads the stored
  // folders.unread_count column (no scan/download); the background INBOX catch-up
  // sync keeps non-active accounts' INBOX thread count fresh.
  ipcMain.handle('accounts:unreadSummary', async (_event, accountIds: string[]) => {
    try {
      const summary = await Promise.all(
        (accountIds ?? []).map(async (accountId) => {
          try {
            const rt = await ensureAccountRuntime(accountId);
            if (!rt?.storage) return { accountId, unread: 0 };
            const folders = await rt.storage.getFolders();
            return { accountId, unread: accountInboxUnread(folders) };
          } catch {
            return { accountId, unread: 0 };
          }
        }),
      );
      return { success: true, data: summary };
    } catch (error) {
      return ipcFailure('accounts:unreadSummary', error, 'Could not count unread emails.');
    }
  });

  logger.info('[IPC] Accounts handlers registered');
}
