import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';
import { useCallback, useEffect, useState } from 'react';

import type { UpdateState } from '../../electron/services/update-policy';

/**
 * Subscribe to the main process's auto-update state.
 *
 * The main process is the single owner of that state; this hook only mirrors
 * it. That is deliberate — a renderer reload, a closed-and-reopened window or a
 * second mount all re-read the truth instead of resurrecting a stale copy, so
 * the dialog can never offer an update that was already installed or skipped.
 */
export const useUpdater = () => {
  const [state, setState] = useState<UpdateState | null>(null);

  useEffect(() => {
    let active = true;

    // Seed from the current state: the renderer usually mounts long after the
    // first background check, so waiting only for pushes would miss it.
    void window.electronAPI?.updater
      ?.getState()
      .then((result) => {
        if (active && result?.success && result.data) setState(result.data);
      })
      .catch(() => {
        // An updater bridge that isn't there (older preload, test harness) just
        // means no update UI — never a broken app.
      });

    // Returns its own disposer; without detaching it a remount would stack a
    // second listener and double-handle every push.
    const dispose = window.electronAPI?.updater?.onState((next) => {
      if (active) setState(next);
    });

    return () => {
      active = false;
      dispose?.();
    };
  }, []);

  const install = useCallback(async (): Promise<boolean | 'cancelled'> => {
    const result = await window.electronAPI?.updater?.install();
    // The user was asked, and goes on writing a message: nothing failed.
    if (result?.code === FAILURE_CODES.CANCELLED) return 'cancelled';
    // On success the app is already quitting, so there is nothing to render.
    return result?.success ?? false;
  }, []);

  const download = useCallback(async () => {
    const result = await window.electronAPI?.updater?.download();
    if (result?.success && result.data) setState(result.data);
    return result?.success ?? false;
  }, []);

  /** The Settings toggle. Returns the state so the switch renders the truth. */
  const setAutoUpdate = useCallback(async (enabled: boolean) => {
    const result = await window.electronAPI?.updater?.setAutoUpdate(enabled);
    if (result?.success && result.data) setState(result.data);
    return result?.success ?? false;
  }, []);

  const check = useCallback(async () => {
    const result = await window.electronAPI?.updater?.check();
    if (result?.success && result.data) setState(result.data);
    return result?.success ?? false;
  }, []);

  const skip = useCallback(async () => {
    await window.electronAPI?.updater?.skip();
  }, []);

  /** `untilEpochSeconds` is the moment the user picked; omitted, six hours. */
  const remindLater = useCallback(async (untilEpochSeconds?: number) => {
    await window.electronAPI?.updater?.remindLater(untilEpochSeconds);
  }, []);

  const dismiss = useCallback(async () => {
    await window.electronAPI?.updater?.dismiss();
  }, []);

  return { state, check, install, download, setAutoUpdate, skip, remindLater, dismiss };
};
