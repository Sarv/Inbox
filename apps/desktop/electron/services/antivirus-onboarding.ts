import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { createLogger, errorDiagnostic, UserFacingError, type AntivirusSetupStatus, type ExtensionPermission } from '@sarvinbox/core';
import { app, shell } from 'electron';

import { getExtensionManager } from '../shared';
import { isDevBuild } from '../utils/dev-mode';

import { readRegistryAccounts } from './accounts-registry';
import { prepareScannerCredentialStorage } from './antivirus-desktop-backend';
import { AntivirusOAuthService, SARV_SCANNER_EXTENSION_ID } from './antivirus-oauth-service';
import { getAntivirusScanService } from './antivirus-scan-service';
import { isScannerExtensionAvailable } from './attachment-download-protection';
import { readBlob, setBlob } from './core-db';

const logger = createLogger('antivirus-onboarding');

const granted: ExtensionPermission[] = ['ui:panel', 'security:scan-attachments'];

/** Install the shipped scanner only on an explicit connection action; never restore revoked permissions silently. */
/**
 * Turn the scanner extension on. Its code only opens a panel, and scanning is the host's,
 * so its code failing to start (no OS sandbox on this Linux, say) is no reason to refuse
 * setup. A failure that leaves it switched off still is.
 */
async function enableScannerExtension(manager: NonNullable<ReturnType<typeof getExtensionManager>>): Promise<void> {
  try {
    await manager.enableExtension(SARV_SCANNER_EXTENSION_ID);
  } catch (error) {
    if (!manager.getRegistry().get(SARV_SCANNER_EXTENSION_ID)?.enabled) throw error;
    logger.warn('The antivirus extension is on, but its background code did not start:', errorDiagnostic(error));
  }
}

export async function prepareBundledAntivirusExtension(): Promise<void> {
  const manager = getExtensionManager();
  if (!manager) throw new UserFacingError('Extensions are not ready. Retry scanner setup or skip for now.');
  const registry = manager.getRegistry();
  const existing = registry.get(SARV_SCANNER_EXTENSION_ID);
  if (existing) {
    if (!granted.every(permission => existing.grantedPermissions.includes(permission))) {
      throw new UserFacingError('Scanner permissions were changed. Review the ClamAV extension in Extensions settings, or skip for now.');
    }
    if (!existing.enabled) await enableScannerExtension(manager);
    return;
  }
  const source = isDevBuild() ? path.resolve(app.getAppPath(), '../../extensions/clamav-scan')
    : path.join(process.resourcesPath, 'optional-extensions', 'clamav-scan');
  let manifest: { id?: unknown; permissions?: unknown; main?: unknown };
  try { manifest = JSON.parse(await readFile(path.join(source, 'sarvinbox-extension.json'), 'utf8')); }
  catch { throw new UserFacingError('The optional antivirus extension is missing from this app. Update Inbox or skip for now.'); }
  const permissions = manifest?.permissions;
  if (!manifest || manifest.id !== SARV_SCANNER_EXTENSION_ID || manifest.main !== 'index.js' ||
    !Array.isArray(permissions) || !granted.every(permission => permissions.includes(permission)) ||
    permissions.some(permission => ![...granted, 'security:scan-body'].includes(permission))) {
    throw new UserFacingError('The bundled antivirus extension has unexpected permissions. Update Inbox or skip for now.');
  }
  // Approved permissions are persisted atomically before the host receives any context.
  await registry.install(source, granted);
  try {
    await enableScannerExtension(manager);
  } catch (error) {
    await registry.grantPermissions(SARV_SCANNER_EXTENSION_ID, []).catch(() => {});
    await registry.disable(SARV_SCANNER_EXTENSION_ID).catch(() => {});
    throw error;
  }
}

/** Set once the profile has had its default install, so the user's later choice stands. */
const DEFAULT_INSTALL_MARKER = 'antivirus-extension:default-installed';

/**
 * Install and switch on the Sarv scanner extension, once per profile.
 *
 * It is on by default, but it scans, warns and blocks nothing until the user
 * signs in to the scanner under Security → Antivirus (see `isScannerSetUp`), so
 * no attachment is sent anywhere without that consent. It runs once: a profile
 * that already has the extension keeps it as it is (switched off stays off),
 * and one the user removes does not come back. When the marker cannot be read
 * nothing happens, because an unreadable marker is not proof of a first run.
 * A failed install leaves no marker, so the next launch tries again.
 */
export async function installDefaultAntivirusExtension(): Promise<void> {
  const manager = getExtensionManager();
  if (!manager) return;
  let marker: Buffer | null;
  try { marker = readBlob(DEFAULT_INSTALL_MARKER); }
  catch (error) {
    logger.warn('Skipping the antivirus extension default install: its marker could not be read', errorDiagnostic(error));
    return;
  }
  if (marker) return;
  if (!manager.getRegistry().get(SARV_SCANNER_EXTENSION_ID)) {
    try { await prepareBundledAntivirusExtension(); }
    catch (error) {
      logger.warn('The antivirus extension could not be installed by default; retrying next launch', errorDiagnostic(error));
      return;
    }
    logger.info('Installed and enabled the antivirus extension by default');
  }
  setBlob(DEFAULT_INSTALL_MARKER, Buffer.from('1'));
}

function assertAuthorized(accountId: string): void {
  const manager = getExtensionManager();
  const extension = manager?.getRegistry().get(SARV_SCANNER_EXTENSION_ID);
  if (!extension || !isScannerExtensionAvailable(manager, SARV_SCANNER_EXTENSION_ID) ||
    !extension.grantedPermissions.includes('security:scan-attachments')) {
    throw new UserFacingError('The antivirus extension is turned off or its scanner permission was revoked.');
  }
  if (typeof accountId !== 'string' || !accountId || !readRegistryAccounts().some(account => account.id === accountId)) {
    throw new UserFacingError('The mailbox for scanner sharing is unavailable. Reconnect email before enabling antivirus.');
  }
}

const oauth = new AntivirusOAuthService({
  scanService: getAntivirusScanService,
  prepareExtension: prepareBundledAntivirusExtension,
  assertAuthorized,
  assertCredentialStorage: prepareScannerCredentialStorage,
  openExternal: url => shell.openExternal(url),
});

export async function getOnboardingScannerSetup(): Promise<AntivirusSetupStatus> {
  const setup = await getAntivirusScanService().getTrustedSetup(SARV_SCANNER_EXTENSION_ID);
  const manager = getExtensionManager();
  const extension = manager?.getRegistry().get(SARV_SCANNER_EXTENSION_ID);
  return { ...setup, enabled: setup.enabled && Boolean(extension?.grantedPermissions.includes('security:scan-attachments') &&
    isScannerExtensionAvailable(manager, SARV_SCANNER_EXTENSION_ID)) };
}

export const connectSarvScannerOAuth = (accountId: string) => oauth.connect(accountId);
export const completeSarvScannerOAuth = (input: { challenge: string; accountId: string; attachmentConsent: boolean }) => oauth.complete(input);
export const cancelSarvScannerOAuth = () => oauth.cancel();
