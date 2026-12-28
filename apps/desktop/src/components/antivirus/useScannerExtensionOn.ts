import { useEffect, useState } from 'react';

import { SARV_SCANNER_EXTENSION_ID } from './useSarvScannerSignIn';

/**
 * Whether the Sarv scanner extension is switched on: null while asking, false
 * when it is off, removed, or the answer could not be read. Read each time the
 * screen opens, because it is switched on and off on another screen
 * (Extensions), and an Antivirus tab shown for an extension that is off would
 * offer a setup nothing uses.
 */
export function useScannerExtensionOn(): boolean | null {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    let current = true;
    const info = window.electronAPI?.extensions?.getInfo;
    if (!info) { setOn(false); return; }
    info(SARV_SCANNER_EXTENSION_ID)
      .then((result: { success: boolean; data?: { enabled?: boolean } }) => { if (current) setOn(Boolean(result?.success && result.data?.enabled)); })
      .catch(() => { if (current) setOn(false); });
    return () => { current = false; };
  }, []);
  return on;
}
