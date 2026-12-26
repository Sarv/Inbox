import { existsSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import path from 'node:path';

import { createLogger, errorDiagnostic, lacksProgramFiles } from '@sarvinbox/core';
import { app } from 'electron';

import { isDevBuild } from '../utils/dev-mode';

import { SARV_SCANNER_EXTENSION_ID } from './antivirus-oauth-service';

const logger = createLogger('antivirus-extension-files');

/** The scanner extension as it comes with this app. */
export const shippedScannerExtension = (): string => (isDevBuild()
  ? path.resolve(app.getAppPath(), '../../extensions/clamav-scan')
  : path.join(process.resourcesPath, 'optional-extensions', 'clamav-scan'));

/**
 * Put back what the installed scanner extension has lost. It comes with the app
 * and is not in the library, so nobody could follow "Install it again". Call it
 * before the extensions are loaded. Whether it is on and what it may do is kept
 * elsewhere and stays; one the user removed has no folder and stays removed.
 */
export async function mendScannerExtension(extensionsDir: string): Promise<void> {
  const installed = path.join(extensionsDir, SARV_SCANNER_EXTENSION_ID);
  try {
    if (!existsSync(installed) || !(await lacksProgramFiles(installed))) return;
    await cp(shippedScannerExtension(), installed, { recursive: true });
    logger.info('Put back missing files of the antivirus extension');
  } catch (error) {
    logger.warn('The antivirus extension lacks files, and they could not be put back:', errorDiagnostic(error));
  }
}
