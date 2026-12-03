/**
 * How the main process handles an OpenPGP failure: what the log may say, and
 * which causes the renderer may act on.
 *
 * CASA 4.1.4: every OpenPGP failure the user can see reads exactly
 * PGP_FAILURE_MESSAGE (`@sarvinbox/core/pgp`), whatever the cause, so whoever
 * crafted a ciphertext or a key learns nothing from the reply about how far
 * the operation got. Callers answer with that constant directly — never with
 * a caught error's message, which for the library's (or the platform's)
 * errors describes internal state.
 *
 * The log keeps the cause as the error's class and code and nothing else: no
 * library reason, no sentence of ours (one used to name the locked key's
 * address), no stack.
 */
import { errorDiagnostic, parseAddresses, type Logger, type SendPgpRequest } from '@sarvinbox/core';
import { PgpOpenError, type PgpFlowCode } from '@sarvinbox/core/pgp';

import { PgpKeyringError, type PgpKeyring } from './pgp-keyring';

/**
 * Write one OpenPGP failure to the log: `context` (what was being done, with
 * ids at most), then the error's class and code — `{ name: 'PgpOpenError',
 * code: 'bad-data' }` — and never its message.
 */
export function logPgpFailure(log: Pick<Logger, 'warn'>, context: string, error: unknown): void {
  log.warn(context, errorDiagnostic(error));
}

/**
 * The prompt a failure calls for, when it is one: `locked` (unlock the key)
 * or `passphrase-required` (ask for a passphrase). Undefined for every other
 * cause, which the renderer must not tell apart.
 */
export function pgpFlowCode(error: unknown): PgpFlowCode | undefined {
  if (error instanceof PgpOpenError && error.code === 'locked') return 'locked';
  if (error instanceof PgpKeyringError && (error.code === 'locked' || error.code === 'passphrase-required')) return error.code;
  return undefined;
}

/**
 * Whether a send that asks to be signed must first unlock the sender's key:
 * `locked`, or null. Asked when the composer hands a send over — before it is
 * queued, because the send itself runs after the undo window, when the
 * composer is gone — and again by the composer's unlock prompt, to tell
 * whether the key it needs is open now (not merely whether some key opened).
 *
 * `locked` is the only answer (CASA 4.1.4: a prompt, decided from the
 * keyring's state, not a failure of the cipher). Any other problem — no key
 * for the address, a keyring or keychain that cannot be read — answers null
 * and is left to the send, which fails with PGP_FAILURE_MESSAGE.
 */
export async function lockedSigningKeyFor(
  request: SendPgpRequest | undefined,
  fromHeader: string,
  keyringFor: () => Pick<PgpKeyring, 'signingKeyFor'>,
): Promise<'locked' | null> {
  if (!request?.sign) return null;
  const from = parseAddresses(fromHeader)[0];
  if (!from) return null;
  try {
    await keyringFor().signingKeyFor(from);
    return null;
  } catch (error) {
    return pgpFlowCode(error) === 'locked' ? 'locked' : null;
  }
}
