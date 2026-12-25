/** The systems Sarv Inbox runs on, for words that differ between them. */
export type DesktopPlatform = 'mac' | 'windows' | 'linux';

/**
 * The system this window runs on, for the user's eyes only: which menu to look
 * in, which key to press. Never for a security decision, which belongs to main.
 */
export function desktopPlatform(platform: string = navigator.platform ?? ''): DesktopPlatform {
  if (/mac/i.test(platform)) return 'mac';
  return /win/i.test(platform) ? 'windows' : 'linux';
}
