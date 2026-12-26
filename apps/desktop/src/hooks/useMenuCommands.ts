import { useEffect, useRef } from 'react';

import { useEmailStore } from '../store/email-store';
import { isWindowCovered } from '../utils/keyboard-scope';

export interface MenuCommandOptions {
  /** The app knows its accounts and can show a screen. Until then a command waits in main. */
  ready: boolean;
  /** Onboarding covers the app: there is nothing to write from, and no settings yet. */
  blocked: boolean;
  openSettings: () => void;
}

/**
 * "New Message" and "Settings…" from the application menu (Cmd/Ctrl+N and Cmd/Ctrl+,).
 * Also the one that opened this window, on macOS: it is fetched as soon as the app is
 * ready. Behind a dialog a command does nothing, like the app's own shortcuts.
 */
export function useMenuCommands({ ready, blocked, openSettings }: MenuCommandOptions): void {
  const latest = useRef({ blocked, openSettings });
  latest.current = { blocked, openSettings };

  useEffect(() => {
    const api = window.electronAPI?.appMenu;
    if (!ready || !api) return;
    const take = async (): Promise<void> => {
      try {
        const command = await api.takeCommand();
        if (!command || latest.current.blocked || isWindowCovered()) return;
        if (command === 'new-message') useEmailStore.getState().openCompose('new');
        else if (command === 'settings') latest.current.openSettings();
      } catch { /* The menu item did nothing; the next click asks again. */ }
    };
    const unsubscribe = api.onCommand(() => { void take(); });
    void take();
    return unsubscribe;
  }, [ready]);
}
