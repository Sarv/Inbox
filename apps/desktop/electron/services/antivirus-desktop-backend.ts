import { AttachmentSizeLimitError, createLogger, FAILURE_CODES, isAttachmentSizeLimitError, UserFacingError, type ExtensionSecurityBackend } from '@sarvinbox/core';

import { getMainWindow, getSyncEngineFor } from '../shared';
import { isDevBuild } from '../utils/dev-mode';

import { requireAccountStorage } from './account-target';
import { readRegistryAccounts } from './accounts-registry';
import { initializeAntivirusScanService, type ScanSource, type ScannerConfiguration } from './antivirus-scan-service';
import { unscannedWarningPreferences } from './attachment-warning-preferences';
import { getBlob, getCoreDb, readBlob, setBlob, deleteBlob } from './core-db';
import { isOsBackedEncryption } from './os-encryption';
import { isEncryptedEnvelope, noteFirstUnseal, openJson, sealJson, type EnvelopeErrors } from './safe-storage-envelope';

const logger = createLogger('antivirus-desktop-backend');

/**
 * The one thing a saved scanner configuration that cannot be opened says, whatever the cause.
 * Every sentence thrown in this file is fixed and written for the user (a
 * `UserFacingError`, which the setup dialog and the panel show as it is); the
 * one IMAP failure is wrapped in its own sentence and kept only as the cause.
 */
const UNREADABLE_CONFIGURATION = 'Scanner configuration cannot be securely read.';
const ENVELOPE_ERRORS: EnvelopeErrors = { locked: UNREADABLE_CONFIGURATION, unknownFormat: UNREADABLE_CONFIGURATION };

const key = (id: string) => {
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(id)) throw new UserFacingError('Invalid scanner extension.');
  return `antivirus-config:${id}`;
};

export function requireScannerSecureStorage(): void {
  if (!isOsBackedEncryption()) {
    throw new UserFacingError('An operating system secure key store is required for scanner credentials.');
  }
}

/** A usable profile can hold a scanner credential in memory without writing it. */
export function prepareScannerCredentialStorage(): void {
  getCoreDb(); // A locked profile must not look like a new empty profile.
}

function scannerConfigurationStore() {
  // Owned by this backend instance. Never serialized, logged or returned to a
  // renderer/extension; a new app process starts with no session credentials.
  const session = new Map<string, ScannerConfiguration>();
  const copy = (config: ScannerConfiguration): ScannerConfiguration => JSON.parse(JSON.stringify(config));
  const readConfiguration = async (id: string): Promise<ScannerConfiguration | undefined> => {
    prepareScannerCredentialStorage();
    const storageKey = key(id);
    const transient = session.get(id);
    if (transient) return copy(transient);
    const blob = getBlob(storageKey);
    if (!blob) return undefined;
    // Never turn an existing encrypted configuration that cannot be opened
    // into "setup missing", or silently replace/downgrade its saved secret.
    requireScannerSecureStorage();
    // Only the OS-key-store form: a scanner credential has no plaintext fallback.
    if (!isEncryptedEnvelope(blob)) throw new UserFacingError(UNREADABLE_CONFIGURATION);
    let config: ScannerConfiguration;
    try { config = openJson<ScannerConfiguration>(blob, ENVELOPE_ERRORS); }
    catch { throw new UserFacingError(UNREADABLE_CONFIGURATION); }
    // CASA 6.7.1: the first opening in a run is recorded — the store and its
    // protection, never the credential, the scanner's address or which scanner.
    noteFirstUnseal(logger, 'antivirus scanner credential store', blob);
    return config;
  };
  const writeConfiguration = async (id: string, config: ScannerConfiguration | undefined, storage?: 'session' | 'os-keychain'): Promise<void> => {
    prepareScannerCredentialStorage();
    const storageKey = key(id);
    if (!config) {
      deleteBlob(storageKey);
      if (getBlob(storageKey)) throw new UserFacingError('Scanner configuration could not be removed.');
      session.delete(id);
      unscannedWarningPreferences.resetAll();
      return;
    }
    if (storage === 'os-keychain') requireScannerSecureStorage();
    if (storage === 'session' || !isOsBackedEncryption()) {
      // A consented fresh credential may shadow a locked saved one for this
      // session. Leave the encrypted blob untouched so it returns after quit
      // or keychain recovery; it is never downgraded or treated as absent.
      session.set(id, copy(config));
      unscannedWarningPreferences.resetAll();
      return;
    }
    const encoded = sealJson(config);
    setBlob(storageKey, encoded);
    if (!getBlob(storageKey)?.equals(encoded)) throw new UserFacingError('Scanner configuration could not be securely saved.');
    session.delete(id);
    unscannedWarningPreferences.resetAll();
  };
  return {
    readConfiguration, writeConfiguration,
    credentialStorage: (id: string): 'os-keychain' | 'session' => session.has(id) || !isOsBackedEncryption() ? 'session' : 'os-keychain',
    newConfigurationStorage: (): 'os-keychain' | 'session' => isOsBackedEncryption() ? 'os-keychain' : 'session',
    savedCredentialsLocked: (id: string): boolean => {
      prepareScannerCredentialStorage();
      return !session.has(id) && !isOsBackedEncryption() && !!getBlob(key(id));
    },
    // Whether a configuration exists, saved or for this session, without
    // opening it. A store that cannot be read answers true: someone who set
    // scanning up must not lose it to a broken read.
    isSetUp: (id: string): boolean => {
      try { return session.has(id) || readBlob(key(id)) !== null; }
      catch { return true; }
    },
  };
}

let activeStore: { isSetUp(id: string): boolean } | null = null;

/**
 * Whether the user has set up this scanner: signed in, or saved its
 * configuration. The Sarv scanner extension is on for everyone, and one
 * nobody has signed in to must protect, warn and block nothing. Answers true
 * before the store exists or when it cannot be read, so the doubt always
 * falls on the side of scanning.
 */
export function isScannerSetUp(extensionId: string): boolean {
  return activeStore ? activeStore.isSetUp(extensionId) : true;
}

function names(value: string | null): string[] {
  try { const parsed: unknown = JSON.parse(value || '[]'); return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === 'string') : []; }
  catch { return []; }
}

async function sources(messageId: string, accountId: string, signal?: AbortSignal): Promise<ScanSource[]> {
  if (signal?.aborted) throw new UserFacingError('Attachment scan cancelled.', { code: FAILURE_CODES.CANCELLED });
  if (!readRegistryAccounts().some(a => a.id === accountId)) throw new UserFacingError('This mailbox is no longer available.');
  const storage = await requireAccountStorage(accountId);
  const email = await storage.getEmail(messageId);
  if (!email) throw new UserFacingError('The selected message was not found in its account.');
  const base = { accountId, messageId };
  if (email.pgpStatus === 'encrypted') {
    return [...names(email.attachmentNames).map(displayName => ({ ...base, kind: 'attachment' as const, displayName: displayName.slice(0, 512),
      byteLength: null, unavailableCode: 'encrypted-content' as const, unavailableReason: 'Encrypted OpenPGP content is not supported for remote scanning.' })),
    { ...base, kind: 'email-body', displayName: 'Message text', byteLength: null,
      unavailableCode: 'encrypted-content' as const, unavailableReason: 'Encrypted OpenPGP content is not supported for remote scanning.' }];
  }
  const folder = await storage.getFolder(email.folderId);
  const sync = getSyncEngineFor(accountId);
  let attachments: ScanSource[] = [];
  if (email.hasAttachments) {
    if (!folder || !email.uid || !sync?.isConnected()) {
      attachments = names(email.attachmentNames).map(displayName => ({ ...base, kind: 'attachment', displayName: displayName.slice(0, 512),
        byteLength: null, unavailableCode: !sync?.isConnected() ? 'account-offline' : 'attachment-location',
        unavailableReason: 'Connect this account to select exact attachment parts.' }));
    } else {
      const parts = await sync.listAttachmentScanParts(folder.path, email.uid, signal).catch(() => { throw new UserFacingError('Attachment metadata could not be retrieved. Reconnect this account and try again.'); });
      if (parts.length > 200) throw new UserFacingError('This message has too many attachment parts to scan.');
      attachments = parts.map(part => ({ ...base, kind: 'attachment', displayName: part.filename.slice(0, 512), partFilename: part.filename, partId: part.partId,
        byteLength: part.byteLength, folderPath: folder.path, uid: email.uid }));
    }
  }
  return [...attachments, { ...base, kind: 'email-body', displayName: 'Message text',
    byteLength: email.rawBody ? Buffer.byteLength(email.rawBody, 'utf8') : null,
    ...(!email.rawBody ? { unavailableReason: 'Open this message and download its text before scanning.' } : {}) }];
}

async function read(source: ScanSource, maxBytes: number, signal?: AbortSignal, onProgress?: (transferredBytes: number) => void): Promise<Buffer> {
  if (signal?.aborted) throw new UserFacingError('Attachment scan cancelled.', { code: FAILURE_CODES.CANCELLED });
  if (!readRegistryAccounts().some(a => a.id === source.accountId)) throw new UserFacingError('This mailbox is no longer available.');
  const storage = await requireAccountStorage(source.accountId);
  const email = await storage.getEmail(source.messageId);
  if (!email || email.pgpStatus === 'encrypted') throw new UserFacingError('Message is unavailable or encrypted.');
  if (source.kind === 'email-body') {
    if (!email.rawBody) throw new UserFacingError('Message text is unavailable.');
    // Over the scanner's limit is its own failure (too large to scan), never "unavailable".
    if (Buffer.byteLength(email.rawBody, 'utf8') > maxBytes) throw new AttachmentSizeLimitError('Message text exceeds the scan limit.');
    return Buffer.from(email.rawBody, 'utf8');
  }
  const folder = await storage.getFolder(email.folderId);
  const sync = getSyncEngineFor(source.accountId);
  if (!folder || folder.path !== source.folderPath || email.uid !== source.uid || !source.partId || !sync?.isConnected()) {
    throw new UserFacingError('The attachment location changed or this account is offline. Select the message again.');
  }
  const content = onProgress
    ? sync.fetchAttachmentScanPart(folder.path, email.uid, source.partId, source.partFilename ?? source.displayName, maxBytes, signal, onProgress)
    : sync.fetchAttachmentScanPart(folder.path, email.uid, source.partId, source.partFilename ?? source.displayName, maxBytes, signal);
  // A part over the scan limit keeps its typed error (too large to scan, not a
  // failed download). Any other IMAP error stays attached only as the cause, for
  // the scan log's one-word diagnosis; its message can quote the mail.
  return content.catch((error: unknown) => {
    if (isAttachmentSizeLimitError(error)) throw error;
    throw Object.assign(new Error('The exact attachment could not be downloaded for scanning.'), { cause: error });
  });
}

export function createAntivirusDesktopBackend(): ExtensionSecurityBackend {
  const store = scannerConfigurationStore();
  activeStore = store;
  return initializeAntivirusScanService({ ...store,
    accounts: () => readRegistryAccounts().map(a => ({ id: a.id, name: a.name || a.email, email: a.email })), sources, read,
    allowDevelopmentLoopback: isDevBuild(),
    openSetup: extensionId => getMainWindow()?.webContents.send('antivirus:openSetup', { extensionId }),
  });
}
