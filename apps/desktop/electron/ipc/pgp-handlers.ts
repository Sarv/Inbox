/**
 * OpenPGP IPC — keys, compose state, and decrypt-on-view.
 *
 * Nothing secret travels to the renderer except what the user is looking at:
 * private keys never cross (backups go straight from here to a file the user
 * picked), and a decrypted message's attachments cross as metadata only — the
 * bytes are written from this process into a save dialog's path.
 *
 * The handler logic is a plain record built from its dependencies, so it is
 * tested without Electron; `registerPgpHandlers` is only the wiring.
 */
import { writeFile } from 'fs/promises';

import {
  classifyFolder, createLogger, hasTag, readRecipients, safeAttachmentFilename, UserFacingError, vouchedAutocryptHeader, waitForAbortableOperation,
} from '@sarvinbox/core';
import { PGP_ENCRYPTED_PLACEHOLDER, PGP_FAILURE_MESSAGE, type PgpFlowCode } from '@sarvinbox/core/pgp';
import { dialog, ipcMain } from 'electron';

import { isLongEnoughPassphrase } from '../../src/config/pgp-passphrase';
import { requireTargetAccountId, resolveNamedOrActiveAccountTarget } from '../services/account-target';
import { readRegistryAccounts } from '../services/accounts-registry';
import { getAttachmentOperationProtection, writeProtectedAttachment, type ProtectedAttachmentOperation } from '../services/attachment-download-protection';
import { markDownloadedFromInternet } from '../services/mark-downloaded';
import { lockedSigningKeyFor, logPgpFailure, pgpFlowCode } from '../services/pgp-failure';
import type { PgpKeyring } from '../services/pgp-keyring';
import { PgpReader, pgpOpenFailure, type StoredSource } from '../services/pgp-reader';
import { getPgpKeyring, onPgpKeysChanged, readPgpPrefsFromSettings } from '../services/pgp-service';
import { attachmentScanRequiredNow } from '../services/scanners-in-use';
import { getMainWindow } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

const logger = createLogger('pgp-handlers');

/**
 * A key operation's answer. On failure `error` is PGP_FAILURE_MESSAGE for
 * every OpenPGP cause (CASA 4.1.4) — PGP_FILE_WRITE_FAILED_MESSAGE is the one
 * other sentence, for a key file the filesystem would not write — and `code`
 * is set only for a prompt the renderer may open (see PgpFlowCode).
 */
export type PgpIpcResult<T> = { success: true; data: T } | { success: false; error: string; code?: PgpFlowCode };

export interface PgpComposeDefaults {
  /** The From address has a usable key of its own — encrypting and signing are possible. */
  hasOwnKey: boolean;
  signByDefault: boolean;
  /** Turn encryption on by itself once every recipient has a key. */
  autoEncrypt: boolean;
}

export interface PgpHandlerDeps {
  keyring: () => PgpKeyring;
  reader: PgpReader;
  autoEncrypt: () => boolean;
  /** Ask where to save; null when the user cancels. */
  chooseSavePath: (defaultName: string, filters?: { name: string; extensions: string[] }[]) => Promise<string | null>;
  writeFile: (filePath: string, content: string | Buffer) => Promise<void>;
  /** Plaintext remote sharing is not covered by the attachment scanner's consent. */
  attachmentScanRequired: () => boolean;
  protectAttachmentSave?<T>(target: { emailId: string; accountId?: string; filename: string },
    consume: (operation: ProtectedAttachmentOperation) => Promise<T>): Promise<T>;
  writeProtectedAttachment?: typeof writeProtectedAttachment;
  /**
   * Marks a saved ATTACHMENT as downloaded from the internet (Gatekeeper /
   * SmartScreen). writeProtectedAttachment marks its own writes; this covers the
   * plain-writeFile fallbacks. Never used for key exports — those are the
   * user's own keys, not mail.
   */
  markDownloaded?: (filePath: string) => Promise<void>;
  /** A key was unlocked: tell the window, without saying which one. */
  announceUnlocked?: () => void;
}

const ok = <T>(data: T): PgpIpcResult<T> => ({ success: true, data });

/**
 * A request the renderer sent without what it needs (a key, a passphrase, an
 * address), or with a new passphrase its own form would not have let through.
 * It is answered like every other OpenPGP failure; its code is for the log.
 */
class PgpRequestError extends Error {
  constructor(readonly code: 'missing-argument' | 'short-passphrase' = 'missing-argument') {
    super(PGP_FAILURE_MESSAGE);
    this.name = 'PgpRequestError';
  }
}

/** What a key backup or public-key export says when the chosen file cannot be written. */
export const PGP_FILE_WRITE_FAILED_MESSAGE = 'The file could not be saved. Choose another location and try again.';

/**
 * The chosen key file would not write. Not an OpenPGP failure — the user can
 * pick another folder — so it keeps its own sentence.
 */
class PgpFileWriteError extends Error {
  constructor() {
    super(PGP_FILE_WRITE_FAILED_MESSAGE);
    this.name = 'PgpFileWriteError';
  }
}

/**
 * A key operation's failure, for the renderer: PGP_FAILURE_MESSAGE whatever
 * the cause (CASA 4.1.4) — a key that will not read, a wrong passphrase, a
 * public key imported as private, a keychain that will not open, an
 * openpgp.js error, a missing argument — plus a code only for a prompt
 * (`locked`, `passphrase-required`). The log gets the class and code.
 */
const failure = (error: unknown): PgpIpcResult<never> => {
  if (error instanceof PgpFileWriteError) return { success: false, error: PGP_FILE_WRITE_FAILED_MESSAGE };
  logPgpFailure(logger, 'OpenPGP request failed', error);
  const code = pgpFlowCode(error);
  return code ? { success: false, error: PGP_FAILURE_MESSAGE, code } : { success: false, error: PGP_FAILURE_MESSAGE };
};

/** What a decrypted attachment's save says when it failed for no reason the user can act on. */
export const PGP_ATTACHMENT_SAVE_FAILED_MESSAGE = 'The attachment could not be saved. Try again, or choose another location.';

/** Fixed words for the window: the save was asked for from somewhere other than the app's own window. */
const SAVE_NOT_FROM_APP_MESSAGE = 'Attachment downloads must be requested from Sarv Inbox.';
/** Fixed words: antivirus is on, and a decrypted attachment cannot be scanned. */
const UNSCANNABLE_MESSAGE = 'Download blocked: encrypted OpenPGP attachments cannot be scanned.';
/** Fixed words: the attachment-protection gate is not ready. */
const PROTECTION_UNAVAILABLE_MESSAGE = 'Attachment protection is unavailable. Try again.';

/**
 * An attachment save's failure (CASA 6.2.1). No OpenPGP operation runs in a
 * save — the plaintext was decrypted, and its errors mapped, when the message
 * was opened — so this is not the OpenPGP sentence: a sentence written for the
 * user (a `UserFacingError`: "Download blocked: …", "Download cancelled.",
 * "Open the message again…") is shown as it is, a recognised failure in its
 * fixed words, and anything else — a write error, whose text names the path —
 * as PGP_ATTACHMENT_SAVE_FAILED_MESSAGE. One log line: class and code.
 */
const saveFailure = (error: unknown): PgpIpcResult<never> =>
  ipcFailure('pgp:saveAttachment', error, PGP_ATTACHMENT_SAVE_FAILED_MESSAGE);

const guarded =
  <A extends unknown[], T>(run: (...args: A) => T | Promise<T>, onFailure: (error: unknown) => PgpIpcResult<never> = failure) =>
  async (...args: A): Promise<PgpIpcResult<T>> => {
    try {
      return ok(await run(...args));
    } catch (error) {
      return onFailure(error);
    }
  };

const requireText = (value: unknown): string => {
  if (typeof value !== 'string' || !value.trim()) throw new PgpRequestError();
  return value;
};

/**
 * A passphrase that is being CHOSEN (a new key, a backup). None at all is the
 * keyring's to judge; one that is too short is refused here as in the form.
 */
const newPassphrase = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !value) return undefined;
  if (!isLongEnoughPassphrase(value)) throw new PgpRequestError('short-passphrase');
  return value;
};

/**
 * A name for the save dialog's default. The dialog's own choice is the real
 * path; this keeps a crafted attachment name ("../../x") from pointing it
 * somewhere else to begin with, and cleans and cuts it as every file written
 * from an attachment is (`safeAttachmentFilename`): too long, it loses
 * characters from its stem, never its extension.
 */
export const safeDefaultName = (name: string, fallback: string): string => safeAttachmentFilename(name, fallback);

const ASC_FILTER = [{ name: 'OpenPGP key', extensions: ['asc'] }];

/** Which file an own key is saved as — the fingerprint's tail, so two keys never collide. */
const keyFileName = (fingerprint: string, kind: 'public' | 'secret') => `${fingerprint.slice(-16)}-${kind}.asc`;

export function createPgpHandlers(deps: PgpHandlerDeps) {
  const saveTo = async (defaultName: string, content: string | Buffer, filters?: typeof ASC_FILTER) => {
    const filePath = await deps.chooseSavePath(defaultName, filters);
    if (!filePath) return { saved: false as const };
    try {
      await deps.writeFile(filePath, content);
    } catch (error) {
      // Not an OpenPGP failure, so not the vague OpenPGP sentence: the user can
      // pick another folder. The code only — fs messages carry the path.
      logger.warn(`Could not write an OpenPGP key file (${(error as NodeJS.ErrnoException)?.code ?? 'error'})`);
      throw new PgpFileWriteError();
    }
    return { saved: true as const, filePath };
  };

  return {
    'pgp:status': guarded(() => ({ keychainAvailable: deps.keyring().keychainAvailable() })),
    'pgp:listOwnKeys': guarded(() => deps.keyring().listOwnKeys()),
    'pgp:generateKey': guarded((input: { name?: string; email?: string; passphrase?: string }) =>
      deps.keyring().generateOwnKey({
        name: typeof input?.name === 'string' ? input.name.trim() : '',
        email: requireText(input?.email).trim(),
        passphrase: newPassphrase(input?.passphrase),
      }),
    ),
    'pgp:importOwnKey': guarded((armored: string, passphrase?: string) =>
      deps.keyring().importOwnKey(requireText(armored), passphrase || undefined),
    ),
    'pgp:unlock': guarded(async (fingerprint: string, passphrase: string) => {
      await deps.keyring().unlockOwnKey(requireText(fingerprint), requireText(passphrase));
      deps.announceUnlocked?.();
    }),
    'pgp:exportOwnKey': guarded(async (fingerprint: string, passphrase: string) => {
      const armored = await deps.keyring().exportOwnKey(requireText(fingerprint), newPassphrase(passphrase) ?? '');
      return saveTo(keyFileName(fingerprint, 'secret'), armored, ASC_FILTER);
    }),
    'pgp:exportPublicKey': guarded((fingerprint: string) =>
      saveTo(keyFileName(fingerprint, 'public'), deps.keyring().exportOwnPublicKey(requireText(fingerprint)), ASC_FILTER),
    ),
    'pgp:deleteOwnKey': guarded((fingerprint: string) => {
      const deleted = deps.keyring().deleteOwnKey(requireText(fingerprint));
      // What that key opened must not stay readable.
      deps.reader.forget();
      return deleted;
    }),
    'pgp:setSignByDefault': guarded((fingerprint: string, on: boolean) =>
      deps.keyring().setSignByDefault(requireText(fingerprint), on === true),
    ),
    'pgp:listContactKeys': guarded(() => deps.keyring().listContactKeys()),
    'pgp:importContactKeys': guarded((armored: string) => deps.keyring().importContactKeys(requireText(armored))),
    'pgp:deleteContactKey': guarded((email: string, fingerprint: string) =>
      deps.keyring().deleteContactKey(requireText(email), requireText(fingerprint)),
    ),
    // The composer sends its entries as they are ("Jane Doe <jane@x.com>"): keys
    // are looked up for the same addresses the send will use.
    'pgp:resolveRecipients': guarded((emails: unknown, retryFailed?: unknown) => {
      const { recipients, invalid } = readRecipients(
        Array.isArray(emails) ? emails.filter((email): email is string => typeof email === 'string') : [],
      );
      return deps.keyring().resolveRecipients(
        [...recipients.map((person) => person.address), ...invalid],
        retryFailed === true ? { discover: true, retryFailed } : { discover: true },
      );
    }),
    // The user compared this key with its owner: it counts as imported by hand from now on.
    'pgp:confirmContactKey': guarded((email: string, fingerprint: string) =>
      deps.keyring().confirmContactKey(requireText(email), requireText(fingerprint)),
    ),
    // The composer's unlock prompt asks whether the key for the address it
    // sends as is still locked — `locked` is the one cause it may know (a
    // prompt); every other answer is false, and the send decides.
    'pgp:signingKeyLocked': guarded(
      async (fromEmail: string) =>
        (await lockedSigningKeyFor({ encrypt: false, sign: true }, typeof fromEmail === 'string' ? fromEmail : '', deps.keyring)) === 'locked',
    ),
    'pgp:composeDefaults': guarded(async (fromEmail: string): Promise<PgpComposeDefaults> => {
      const ring = deps.keyring();
      const from = typeof fromEmail === 'string' ? fromEmail : '';
      const [ownKey, signByDefault] = from
        ? await Promise.all([ring.ownPublicKeyFor(from), ring.signsByDefault(from)])
        : [null, false];
      return { hasOwnKey: ownKey !== null, signByDefault: ownKey !== null && signByDefault, autoEncrypt: deps.autoEncrypt() };
    }),
    // Returns the reader's own result shape: a refusal ("locked", "failed") is
    // a state the reader shows, not an IPC failure. A missing id reads like
    // any other failure to open.
    'pgp:open': async (emailId: string, accountId?: string) => {
      if (typeof emailId !== 'string' || !emailId) return pgpOpenFailure();
      return deps.reader.open(emailId, accountId);
    },
    'pgp:openDraft': async (emailId: string, accountId?: string) => {
      if (typeof emailId !== 'string' || !emailId) return pgpOpenFailure();
      return deps.reader.openDraft(emailId, accountId);
    },
    'pgp:saveAttachment': guarded(async (emailId: string, accountId: string | undefined, index: number) => {
      const requireUnprotectedSave = () => {
        if (deps.attachmentScanRequired()) throw new UserFacingError(UNSCANNABLE_MESSAGE);
      };
      if (!deps.protectAttachmentSave) requireUnprotectedSave();
      const attachment = deps.reader.attachment(emailId, accountId, index);
      if (!attachment) throw new UserFacingError('Open the message again to save this attachment.');
      if (deps.protectAttachmentSave) {
        return deps.protectAttachmentSave({ emailId, accountId, filename: attachment.name }, async operation => {
          await operation.assertCurrent();
          const filePath = await waitForAbortableOperation(deps.chooseSavePath(safeDefaultName(attachment.name, 'attachment')), operation.signal);
          if (!filePath) return { saved: false as const };
          await operation.assertCurrent();
          if (deps.writeProtectedAttachment) {
            await deps.writeProtectedAttachment(filePath, attachment.content, operation.signal, operation.assertCurrent);
          } else {
            if (operation.notScanned) throw new UserFacingError(PROTECTION_UNAVAILABLE_MESSAGE);
            await deps.writeFile(filePath, attachment.content);
            await deps.markDownloaded?.(filePath);
          }
          await operation.assertCurrent();
          return { saved: true as const, filePath, ...(operation.notScanned ? { notScanned: true } : {}) };
        });
      }
      const filePath = await deps.chooseSavePath(safeDefaultName(attachment.name, 'attachment'));
      if (!filePath) return { saved: false as const };
      requireUnprotectedSave();
      await deps.writeFile(filePath, attachment.content);
      await deps.markDownloaded?.(filePath);
      return { saved: true as const, filePath };
    }, saveFailure),
  };
}

/** The server an account reads its mail from, or undefined when the list of accounts does not say. */
function mailHostOf(accountId: string | null | undefined): string | undefined {
  try {
    const host = readRegistryAccounts().find((account) => account.id === accountId)?.imapConfig?.host;
    return typeof host === 'string' ? host : undefined;
  } catch {
    return undefined;
  }
}

/** The stored message's raw source and sender, from the account that owns it. */
export async function storedSourceFor(emailId: string, accountId?: string): Promise<StoredSource | null> {
  const { storage, syncEngine, accountId: owner } = await resolveNamedOrActiveAccountTarget(accountId);
  const email = await storage.getEmail(emailId);
  if (!email) return null;
  const fromAddress = email.fromAddress ?? null;
  // A draft encrypted here and not yet on the server (offline, or the append
  // failed) keeps its ciphertext as its raw body — the placeholder means a
  // synced row, whose source is on the server.
  const localCiphertext =
    email.pgpStatus === 'encrypted' && email.rawBody && email.rawBody !== PGP_ENCRYPTED_PLACEHOLDER ? email.rawBody : null;
  if (!email.uid || !syncEngine) return localCiphertext ? { raw: localCiphertext, fromAddress } : null;
  const folder = await storage.getFolder(email.folderId);
  if (!folder) return null;
  const raw = await syncEngine.getRawSource(emailId, folder.path, email.uid);
  if (raw) {
    // Mail in Spam says nothing about a key, as on arrival.
    const inSpam = classifyFolder(folder) === 'spam' || hasTag(email.tags ?? '', 'spam');
    const vouchedAutocrypt = inSpam ? null : vouchedAutocryptHeader(raw, mailHostOf(owner));
    return { raw, fromAddress, ...(vouchedAutocrypt ? { vouchedAutocrypt } : {}) };
  }
  return localCiphertext ? { raw: localCiphertext, fromAddress } : null;
}

let reader: PgpReader | null = null;

/** The process's one reader, so its cache can be cleared from wherever keys change. */
export function getPgpReader(): PgpReader {
  reader ??= new PgpReader({ keyring: getPgpKeyring, source: storedSourceFor });
  return reader;
}

export function registerPgpHandlers(): void {
  const tellWindow = (channel: 'pgp:unlocked' | 'pgp:keysChanged') => {
    const window = getMainWindow();
    if (window && !window.isDestroyed()) window.webContents.send(channel);
  };
  // Open screens ask for keys again: the composer's lock, Settings → Encryption.
  onPgpKeysChanged(() => tellWindow('pgp:keysChanged'));
  const handlers = createPgpHandlers({
    keyring: getPgpKeyring,
    reader: getPgpReader(),
    autoEncrypt: () => {
      try {
        return readPgpPrefsFromSettings().autoEncrypt;
      } catch {
        return false;
      }
    },
    chooseSavePath: async (defaultName, filters) => {
      const options: Electron.SaveDialogOptions = { defaultPath: defaultName, filters };
      const window = getMainWindow();
      const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
      return result.canceled || !result.filePath ? null : result.filePath;
    },
    // 0600 where POSIX modes exist; a no-op on Windows, where the folder's ACL governs.
    writeFile: (filePath, content) => writeFile(filePath, content, { mode: 0o600 }),
    attachmentScanRequired: attachmentScanRequiredNow,
    protectAttachmentSave: async (target, consume) => {
      const operations = getAttachmentOperationProtection();
      if (!operations) throw new UserFacingError(PROTECTION_UNAVAILABLE_MESSAGE);
      return operations.run(target.emailId, requireTargetAccountId(target.accountId), target.filename, consume, undefined,
        UNSCANNABLE_MESSAGE, 'download');
    },
    writeProtectedAttachment,
    markDownloaded: markDownloadedFromInternet,
    announceUnlocked: () => tellWindow('pgp:unlocked'),
  });
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (channel === 'pgp:saveAttachment') {
        const window = getMainWindow();
        if (!window || event?.sender !== window.webContents || event?.senderFrame !== window.webContents.mainFrame) {
          return saveFailure(new UserFacingError(SAVE_NOT_FROM_APP_MESSAGE));
        }
      }
      return (handler as (...a: unknown[]) => unknown)(...args);
    });
  }
}
