/**
 * Whether the window shows in-app notices now. A page that has not started yet
 * takes a message and drops it, without an error: who sent it believes it was
 * shown. So the page says when it listens, and a new page starts from nothing.
 */
import type { BrowserWindow, WebContents } from 'electron';

const listening = new WeakSet<WebContents>();
const watched = new WeakSet<WebContents>();

/** The page in `contents` started or stopped showing notices. */
export function noteInAppListening(contents: WebContents, on: boolean): void {
  if (!on) { listening.delete(contents); return; }
  listening.add(contents);
  if (watched.has(contents)) return;
  watched.add(contents);
  // Reloaded, or crashed: that page is gone without a word.
  const gone = () => { listening.delete(contents); };
  contents.on('did-navigate', gone);
  contents.on('render-process-gone', gone);
}

/** True when a notice sent to this window now is one the user sees. */
export function showsInAppNotices(window: BrowserWindow | null | undefined): window is BrowserWindow {
  return !!window && !window.isDestroyed() && !window.webContents.isLoadingMainFrame() && listening.has(window.webContents);
}
