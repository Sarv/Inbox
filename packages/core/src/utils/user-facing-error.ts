/**
 * What a failure may tell the app window (CASA 6.2.1: no verbose error output
 * in production).
 *
 * A caught error's message is not ours to show. ImapFlow and nodemailer
 * quote the server's reply, Node's file errors quote the path, a resolver
 * names the host, SQLite names the table, and a parse error quotes the text
 * it choked on. So an IPC answer carries either a sentence our code wrote FOR
 * the user, or a fixed sentence chosen by what kind of failure it was — never
 * the message of an error some library raised.
 *
 * {@link UserFacingError} is the first kind: throw (or return) it when the
 * message is a sentence written here for the person at the screen — "Type the
 * exact confirmation", "This account is not available right now." — and it
 * reaches the window as written. Everything else is answered by the desktop
 * main process's `publicErrorMessage` (apps/desktop/electron/utils/ipc-failure.ts):
 * a fixed sentence for a failure it recognises, or the handler's own fixed
 * fallback.
 *
 * {@link FAILURE_CODES} are the stable codes an answer carries next to that
 * sentence, for the renderer to branch on. The renderer never reads the
 * sentence to decide anything.
 *
 * Pure (zero imports): the renderer reads the codes as
 * `@sarvinbox/core/user-facing-error`.
 */

/**
 * The codes an IPC failure answer (`{ success: false, error, code }`) may
 * carry. Stable strings: the renderer compares against them, so a code is
 * never renamed, only added. The security refusals keep the codes their
 * errors already carry (and the window's banners already read).
 */
export const FAILURE_CODES = Object.freeze({
  /** The server could not be reached: offline, DNS, a dropped connection. */
  NETWORK_UNREACHABLE: 'NETWORK_UNREACHABLE',
  /** The server (or the operation) took too long to answer. */
  NETWORK_TIMEOUT: 'NETWORK_TIMEOUT',
  /** Something at that address refused the connection (ECONNREFUSED). */
  CONNECTION_REFUSED: 'CONNECTION_REFUSED',
  /** The server's certificate is not trusted (CASA 4.1.2). */
  CERTIFICATE_UNTRUSTED: 'CERTIFICATE_UNTRUSTED',
  /** A STARTTLS account's server would not encrypt (CASA M-5). */
  STARTTLS_UNAVAILABLE: 'STARTTLS_UNAVAILABLE',
  /** Connection security None for a server that is not this computer (CASA 4.1.2). */
  PLAINTEXT_NOT_ALLOWED: 'PLAINTEXT_NOT_ALLOWED',
  /** The server did not accept the sign-in (password, app password, token). */
  AUTH_REFUSED: 'AUTH_REFUSED',
  /**
   * An OAuth sign-in was about to be sent to a server that is not its
   * provider's own (token-destinations.ts): refused before anything was
   * contacted, so signing in again does not help.
   */
  TOKEN_DESTINATION_REFUSED: 'TOKEN_DESTINATION_REFUSED',
  /** The server is throttling, or the account is at its connection limit. */
  RATE_LIMITED: 'RATE_LIMITED',
  /** A named account cannot be opened (unknown, removed, held). */
  ACCOUNT_UNAVAILABLE: 'ACCOUNT_UNAVAILABLE',
  /** The same work is already running; this request was a no-op. */
  ALREADY_IN_PROGRESS: 'ALREADY_IN_PROGRESS',
  /** The user (or the app, shutting down) cancelled it: nothing to report as a failure. */
  CANCELLED: 'CANCELLED',
  /** An attachment is larger than the limit the operation reads up to. */
  ATTACHMENT_SIZE_LIMIT: 'ATTACHMENT_SIZE_LIMIT',
  /** An attachment's bytes are not the type its name says (CASA 5.2.1): it may be saved, not opened. */
  ATTACHMENT_CONTENT_MISMATCH: 'ATTACHMENT_CONTENT_MISMATCH',
  /**
   * This device cannot protect a secret right now (no Secret Service keyring
   * on Linux, the macOS Keychain or Windows DPAPI unavailable), so nothing was
   * saved: retrying will not help until the user fixes that.
   */
  SECURE_STORAGE_UNAVAILABLE: 'SECURE_STORAGE_UNAVAILABLE',
} as const);

/** One of {@link FAILURE_CODES}. */
export type FailureCode = (typeof FAILURE_CODES)[keyof typeof FAILURE_CODES];

/**
 * The brand. `Symbol.for` puts it in the runtime-wide registry, so an error
 * built by one copy of this module (the core bundle, a second bundle, a
 * re-imported module under test) is recognised by every other copy, where
 * `instanceof` against one copy's class is false for the other's errors.
 */
const USER_FACING = Symbol.for('sarvinbox.user-facing-error');

/** A code is an identifier, never prose (the same rule as `errorDiagnostic`). */
const CODE = /^[A-Za-z0-9_.:-]{1,48}$/;

export interface UserFacingErrorOptions {
  /** A stable code the renderer may branch on: one of {@link FAILURE_CODES}, or a flow's own. */
  code?: string;
}

/**
 * An error whose message our code wrote for the user, safe to show as it is.
 *
 * Only for a sentence written here: fixed words, or words built from what
 * the user typed on the screen that asked. Never put a caught error's
 * message, a server's reply, a file path, an account id (it spells out the
 * owner's address) or mail text in one. It carries no `cause` on purpose: a
 * caller that logs or shows the error whole must not find the library's
 * error behind it.
 */
export class UserFacingError extends Error {
  /** A stable code (identifier only; an invalid one is dropped). */
  readonly code?: string;

  constructor(message: string, options: UserFacingErrorOptions = {}) {
    super(message);
    this.name = 'UserFacingError';
    if (typeof options.code === 'string' && CODE.test(options.code)) this.code = options.code;
    // Non-enumerable: never copied into a log line or a structured clone.
    Object.defineProperty(this, USER_FACING, { value: true });
  }
}

/**
 * Whether `error` is a {@link UserFacingError} (or a subclass) with a message
 * to show, from any copy of this module.
 */
export function isUserFacingError(error: unknown): error is UserFacingError {
  if (typeof error !== 'object' || error === null) return false;
  if ((error as { [USER_FACING]?: unknown })[USER_FACING] !== true) return false;
  const { message } = error as { message?: unknown };
  return typeof message === 'string' && message.trim().length > 0;
}
