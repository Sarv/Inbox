/**
 * IPC surface for the secure per-account credential vault (safeStorage-backed).
 * The renderer uses these to stash secrets in the main process instead of
 * writing IMAP/SMTP passwords to plaintext localStorage. It is write-only for
 * the renderer: main reads the vault itself when it connects.
 *
 * Every channel that names an account acts only on a CONFIGURED one (CASA
 * 3.1.4), read with the throwing registry reader — "the registry could not be
 * read" refuses, it never reads as "not configured" or as "configured":
 *   - `secureCreds:set` / `secureCreds:delete`: a registered account, or the
 *     one being ADDED right now (main's own sign-in proof, account-add-proof:
 *     the add flow vaults the password after its first connect, before the
 *     window mirrors the new registry row). Any other id is refused, so the
 *     window cannot overwrite or delete another id's saved password.
 *   - `secureCreds:reveal`: a registered account only, named in the Touch ID
 *     prompt, so the user knows whose password they are revealing.
 */
import { createLogger, FAILURE_CODES } from '@sarvinbox/core';
import { ipcMain, systemPreferences } from 'electron';

import { hasVerifiedAccount } from '../services/account-add-proof';
import { readRegistryAccounts, type RegistryAccount } from '../services/accounts-registry';
import { backupCoreDbSoon } from '../services/core-db';
import {
  setAccountSecrets,
  getAccountSecrets,
  deleteAccountSecrets,
  isSecureStorageAvailable,
  type AccountSecrets,
} from '../services/secure-credential-store';
import { requestSecureStorageAccess } from '../services/secure-storage-access';
import { getSecureStorageStatus } from '../services/secure-storage-status';
import { ipcFailure } from '../utils/ipc-failure';

const logger = createLogger('secure-credentials-handlers');

type CredentialKind = 'imap' | 'smtp';
const isCredentialKind = (value: unknown): value is CredentialKind => value === 'imap' || value === 'smtp';

/** The configured account `accountId` names, or null. THROWS when the registry cannot be read. */
function registeredAccount(accountId: unknown): RegistryAccount | null {
  if (typeof accountId !== 'string' || !accountId) return null;
  return readRegistryAccounts().find((account) => account.id === accountId) ?? null;
}

/**
 * Whether the window may write or delete `accountId`'s vault entry: a
 * configured account, or the account an add is completing (main saw it sign
 * in: a proof not yet spent, or the one its activation used). THROWS when the
 * registry cannot be read.
 */
function mayChangeVaultEntry(accountId: unknown): accountId is string {
  if (typeof accountId !== 'string' || !accountId) return false;
  return registeredAccount(accountId) !== null || hasVerifiedAccount(accountId);
}

/** Whether `secrets` hold a password that `saved` does not. The window sends the one it has at every connect. */
const isNewPassword = (secrets: AccountSecrets | null | undefined, saved: AccountSecrets | null): boolean =>
  (['imap', 'smtp'] as const).some((kind) => !!secrets?.[kind]?.password && secrets[kind].password !== saved?.[kind]?.password);

/**
 * The Touch ID reason for revealing `kind`'s password of `account`: macOS
 * shows "Sarv Inbox is trying to <reason>". Names the address (and the server,
 * for the same address configured on two servers), never the password.
 */
export function revealPromptReason(account: RegistryAccount, kind: CredentialKind): string {
  const config = kind === 'smtp' ? account.smtpConfig : account.imapConfig;
  const host = typeof config?.host === 'string' && config.host ? ` on ${config.host}` : '';
  return `reveal the saved ${kind === 'smtp' ? 'sending' : 'mailbox'} password for ${account.email}${host}`;
}

export function registerSecureCredentialsHandlers(): void {
  ipcMain.handle('secureCreds:set', async (_e, accountId: unknown, secrets: AccountSecrets) => {
    try {
      if (!mayChangeVaultEntry(accountId)) {
        logger.warn('[SecureCreds] set refused: not a configured account or one being added');
        // Coded: the registry WAS read and does not list it — settled, unlike a
        // failed read (no code), so the startup migration can tell "this account
        // is gone" from "try again next launch".
        return { success: false, error: 'The password could not be saved for this account.', code: FAILURE_CODES.ACCOUNT_UNAVAILABLE };
      }
      const saved = await getAccountSecrets(accountId);
      await setAccountSecrets(accountId, secrets);
      // The backup of the core DB brings the account back with the password it has:
      // none for sending while that is being set up, or one the server refuses.
      if (isNewPassword(secrets, saved)) backupCoreDbSoon();
      return { success: true, encrypted: isSecureStorageAvailable() };
    } catch (error) {
      return ipcFailure('secureCreds:set', error, 'The password could not be saved.');
    }
  });

  // Deliberately NO `secureCreds:get`. Returning decrypted passwords to the
  // renderer (which also renders untrusted email HTML) bypassed the Touch ID
  // gate on `secureCreds:reveal` and let anything with renderer access — a
  // script, DevTools — read every mailbox password. Main injects the password
  // itself when it connects (vault-credentials.ts).
  //
  // No `secureCreds:has` / `secureCreds:available` either (removed in 1.5.4:
  // nothing in the app called them). `hasPassword` answers the one yes/no the
  // forms need, and `status` the protection state.

  ipcMain.handle('secureCreds:delete', async (_e, accountId: unknown) => {
    try {
      if (!mayChangeVaultEntry(accountId)) {
        logger.warn('[SecureCreds] delete refused: not a configured account or one being added');
        return { success: false, error: 'The saved password could not be deleted for this account.', code: FAILURE_CODES.ACCOUNT_UNAVAILABLE };
      }
      await deleteAccountSecrets(accountId);
      return { success: true };
    } catch (error) {
      return ipcFailure('secureCreds:delete', error, 'The saved password could not be deleted.');
    }
  });

  ipcMain.handle('secureCreds:status', async () => {
    try { return { success: true, data: getSecureStorageStatus() }; }
    catch { return { success: false, error: 'Secure-storage protection could not be checked.' }; }
  });

  ipcMain.handle('secureCreds:requestAccess', async () => {
    try { return { success: true, data: await requestSecureStorageAccess() }; }
    catch { return { success: false, error: 'macOS could not authorize secure storage. Try again after signing out and back in, or restarting your Mac.' }; }
  });

  // Boolean-only existence check — does the vault actually hold a password for
  // this account/kind? Lets the UI decide "show masked field + reveal" vs "show
  // nothing (first-time setup)" WITHOUT pulling the plaintext into the renderer.
  ipcMain.handle('secureCreds:hasPassword', async (_e, accountId: string, kind: CredentialKind = 'smtp') => {
    try {
      const secrets = await getAccountSecrets(accountId) as { imap?: { password?: string }; smtp?: { password?: string } } | null;
      // Report ONLY a real stored password for THIS kind. Do NOT fall back to the
      // IMAP password for SMTP — SMTP can have a different password, and revealing
      // the IMAP one is misleading (it fails the SMTP login). No stored SMTP
      // password → the field shows first-time entry so the user types the right one.
      const has = isCredentialKind(kind) && !!secrets?.[kind]?.password;
      return { success: true, data: has };
    } catch (error) {
      return ipcFailure('secureCreds:hasPassword', error, 'Could not check for a saved password.');
    }
  });

  // Reveal a stored password to the renderer ONLY after an OS-level auth prompt
  // (Touch ID on macOS). This protects against a casual snooper at an unlocked
  // machine clicking "show password" — they can't reveal it without the owner's
  // fingerprint/keychain auth. Where biometric isn't available we refuse rather
  // than reveal silently, and the UI keeps the "leave blank to keep" flow.
  //
  // Only for a configured account (checked BEFORE any prompt: no prompt for an
  // id main does not know), and the prompt names that account, so a page that
  // asks for one account's password while the user thinks of another is seen
  // for what it is. The answers are fixed tokens the form maps to its own
  // words: biometric-unavailable, auth-cancelled, no-stored-password,
  // account-unavailable.
  ipcMain.handle('secureCreds:reveal', async (_e, accountId: unknown, kind: unknown = 'smtp') => {
    try {
      if (!isCredentialKind(kind)) return { success: false, error: 'no-stored-password' };
      const canBiometric = process.platform === 'darwin'
        && typeof systemPreferences.canPromptTouchID === 'function'
        && systemPreferences.canPromptTouchID();
      if (!canBiometric) {
        return { success: false, error: 'biometric-unavailable' };
      }
      const account = registeredAccount(accountId);
      if (!account) {
        logger.warn('[SecureCreds] reveal refused: not a configured account');
        return { success: false, error: 'account-unavailable', code: FAILURE_CODES.ACCOUNT_UNAVAILABLE };
      }
      try {
        await systemPreferences.promptTouchID(revealPromptReason(account, kind));
      } catch {
        return { success: false, error: 'auth-cancelled' };
      }
      const secrets = await getAccountSecrets(account.id) as { imap?: { password?: string }; smtp?: { password?: string } } | null;
      const password = secrets?.[kind]?.password;
      if (!password) return { success: false, error: 'no-stored-password' };
      return { success: true, data: { password } };
    } catch (error) {
      // An unreadable registry or vault: nothing is revealed.
      return ipcFailure('secureCreds:reveal', error, 'Could not reveal the saved password.');
    }
  });
}
