import { getExtensionManager } from '../shared';

import { isScannerSetUp } from './antivirus-desktop-backend';
import { attachmentScanRequired, downloadScanners, type DownloadScanner } from './attachment-download-protection';

/**
 * The scanner extensions as every attachment guard must see them: a scanner
 * nobody has set up (signed in to) is not in use. The one place the extension
 * manager and the scanner setup store are joined, so no guard can forget the
 * second half and start warning or blocking for everyone.
 */
export function scannersInUse(): DownloadScanner[] {
  return downloadScanners(getExtensionManager(), isScannerSetUp);
}

/** Whether attachments must be scanned before anything reads them right now. */
export function attachmentScanRequiredNow(): boolean {
  return attachmentScanRequired(getExtensionManager(), isScannerSetUp);
}
