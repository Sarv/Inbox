import { dialog, type MessageBoxOptions, type MessageBoxReturnValue } from 'electron';

import { flushFileLogger } from './file-logger';

/**
 * The dialogs of a start that stops. They have no window, so macOS runs them in
 * place and nothing else in the main process moves until they are answered (an
 * error box does that everywhere). The line that says why the start stopped
 * would still wait for app.log's own stream then, and be lost if the app is
 * ended from outside: Force Quit, a shutdown, a kill. So the log is written
 * first. Use these instead of `dialog.*` wherever startup logs and then asks.
 */
export function showStartupDialog(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  flushFileLogger();
  return dialog.showMessageBox(options);
}

/** {@link showStartupDialog} for the plain error box. */
export function showStartupErrorBox(title: string, message: string): void {
  flushFileLogger();
  dialog.showErrorBox(title, message);
}
