/**
 * Sentences main answers when it will not, or cannot, open or download an
 * attachment for a reason the user can act on, and the window shows as
 * written. Shared by main (which throws them) and the renderer (whose list of
 * host sentences lets them through), like attachment-scan-failures: one place,
 * so the window cannot fall behind what main says and replace an answer that
 * explains itself with "Try again", which fails the same way every time.
 *
 * Fixed words only: never a file name, a path or the OS's own answer.
 */

/** The OS has no app registered for the file main handed it. */
export const NO_APP_TO_OPEN_MESSAGE = 'No app on this computer can open this file.';

/** The attachment's type is one Sarv Inbox never hands to another app. */
export const ATTACHMENT_TYPE_NOT_OPENABLE_MESSAGE = 'This file type cannot be opened from Sarv Inbox';

/** The same attachment is already being downloaded (code ALREADY_IN_PROGRESS). */
export const ATTACHMENT_DOWNLOAD_IN_PROGRESS_MESSAGE = 'This attachment download is already in progress';
