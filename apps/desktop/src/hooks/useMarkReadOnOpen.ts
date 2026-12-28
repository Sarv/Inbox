import { useEffect, useState } from 'react';

import { SETTINGS_KEY, SETTINGS_WRITTEN_EVENT } from '../config/inbox-types';
import { readAppSettings } from '../utils/app-settings';

/**
 * Settings → General, "Mark mail as read when I open it", kept current: a
 * change made while a message is on screen counts from the next message on,
 * also in a message window (another window's write arrives as `storage`).
 *
 * Held in state rather than read on every render: the reading pane renders
 * many times while a body arrives, and the settings hold whole signatures.
 */
export function useMarkReadOnOpen(): boolean {
  const [on, setOn] = useState(() => readAppSettings().markReadOnOpen);
  useEffect(() => {
    const read = () => setOn(readAppSettings().markReadOnOpen);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === SETTINGS_KEY) read();
    };
    read(); // a choice made between the first render and this subscription
    window.addEventListener(SETTINGS_WRITTEN_EVENT, read);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(SETTINGS_WRITTEN_EVENT, read);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  return on;
}
