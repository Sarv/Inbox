import { app } from 'electron';

import type { SecureStorageAccessResult } from '../../src/types/secure-storage';

import { relaunchForSecureStorage } from './secure-storage-relaunch';
import { prepareMacKeychain, probeSecureStorage } from './secure-storage-startup';

let pending: Promise<SecureStorageAccessResult> | undefined;
let restarting = false;

/** One native prompt globally, even when the banner and Security panel both request it. */
export function requestSecureStorageAccess(): Promise<SecureStorageAccessResult> {
  if (pending) return pending;
  pending = (async (): Promise<SecureStorageAccessResult> => {
    if (process.platform !== 'darwin') return { outcome: 'unavailable', status: -4 };
    // The same rule as startup: an open keychain is not asked to unlock again
    // (an out-of-sync one refuses every unlock while still open); the probe decides.
    const access = await prepareMacKeychain({ foregroundMac: async () => { app.focus({ steal: true }); } });
    if (!access.ready) return { outcome: access.outcome, status: access.status };
    if (probeSecureStorage()) return { outcome: 'authorized', status: access.status, restarting: false };
    // The keychain can be open while the synchronous encryption backend still
    // remembers a failed lookup. A fresh process is necessary to retry.
    relaunchForSecureStorage();
    restarting = true;
    setImmediate(() => app.quit());
    return { outcome: 'authorized', status: access.status, restarting: true };
  })().finally(() => { if (!restarting) pending = undefined; });
  return pending;
}
