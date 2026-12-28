import { net } from 'electron';

/**
 * Whether this computer has no network link at all. Only a definite answer
 * counts: not knowing (no such API outside Electron's main process) is not
 * being offline, and a link that is up says nothing about any server.
 */
export function looksOffline(): boolean {
  try {
    return net?.isOnline?.() === false;
  } catch {
    return false;
  }
}
