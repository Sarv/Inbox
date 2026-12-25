/**
 * The REAL log helpers from core, for a test that mocks `@sarvinbox/core`
 * with only the pieces it needs. Product code routes account ids, folder and
 * label names, paths and errors through these before they reach a log line,
 * so a mock without them fails at the first log line — and a stand-in would
 * hide what the line really says. Spread it first in the mock factory:
 *
 *   vi.mock('@sarvinbox/core', async () => ({
 *     ...(await import('../../../helpers/core-log-helpers')),
 *     createLogger: () => quietLogger,
 *   }));
 *
 * It also carries what a handler's failure answer is built from
 * (`ipcFailure` / `publicErrorMessage` in electron/utils/ipc-failure.ts, and
 * the IPC safety net): `UserFacingError` and its codes, and the classifiers
 * that pick the fixed sentence. A stand-in for those would let a test pass
 * an answer the real classifier words differently — or one that quotes the
 * error.
 */
export * from '../../../../packages/core/src/utils/error-diagnostic';
export * from '../../../../packages/core/src/utils/log-labels';
export * from '../../../../packages/core/src/utils/log-paths';
export { hostForLog, messageIdForLog, toOneLine } from '../../../../packages/core/src/utils/log-text';
export * from '../../../../packages/core/src/utils/user-facing-error';
export {
  isAuthError,
  isConnectionError,
  isConnectionRefusedError,
  isNetworkTimeoutError,
  isQuotaError,
  isRateLimited,
  isStartTlsUnavailableError,
} from '../../../../packages/core/src/imap/imap-errors';
export { isAttachmentSizeLimitError } from '../../../../packages/core/src/imap/attachment-size-limit';
export { gotNoAnswer, isAuthTokenError, isNoConnectionError, isStarttlsRefusedError } from '../../../../packages/core/src/smtp/smtp-errors';
export { oauthTokenErrorOf } from '../../../../packages/core/src/oauth/oauth-errors';
export { isPlaintextNotAllowedError, PLAINTEXT_NOT_ALLOWED_MESSAGE } from '../../../../packages/core/src/utils/connection-security';
export { isCertificateUntrustedError } from '../../../../packages/core/src/utils/tls';
