/**
 * The OpenPGP step of sending: what happens to a message between MailComposer
 * building it and SMTP carrying it (SMTPClient.sendEmail's `transformMime`).
 *
 *   - Every message from an address the user has a key for carries an
 *     Autocrypt header, so correspondents can encrypt back without a lookup.
 *     This part is best-effort: a keyring that cannot be read sends the
 *     message exactly as built.
 *   - When the send asks for encryption, EVERY recipient must have a key; one
 *     without refuses the send. Nothing ever silently drops to plaintext.
 *     The sender's own key is added so the Sent copy stays readable.
 *   - When it asks for a signature, the key for the From address signs; a
 *     missing or locked key refuses the send rather than sending it unsigned.
 *
 * Refusals are `OutgoingMimeError(PGP_FAILURE_MESSAGE, false)`: permanent for
 * the outbox, which then surfaces the message instead of retrying something
 * that cannot work until the user acts. Every refusal reads the same (CASA
 * 4.1.4) — a recipient without a key, an openpgp.js error; the composer
 * already names recipients without a key before the send, and the log keeps
 * the cause as the error's class and code. The one exception is a key locked
 * this session, a prompt: PGP_UNLOCK_THEN_RETRY_MESSAGE with code `locked`.
 */
import {
  OutgoingMimeError,
  createLogger,
  parseAddresses,
  type OutgoingMimeTransform,
  type SendPgpRequest,
} from '@sarvinbox/core';
import {
  PGP_FAILURE_MESSAGE,
  PGP_UNLOCK_THEN_RETRY_MESSAGE,
  buildAutocryptHeader,
  encryptOutgoingMime,
  signOutgoingMime,
  withHeader,
} from '@sarvinbox/core/pgp';

import { logPgpFailure, pgpFlowCode } from './pgp-failure';
import { PgpKeyringError, type PgpKeyring } from './pgp-keyring';

const logger = createLogger('pgp-outgoing');

/** A send refused here before any OpenPGP runs. Its code is for the log; its message the one sentence. */
class PgpSendRefusal extends Error {
  constructor(readonly code: 'no-signing-key' | 'no-recipient-key') {
    super(PGP_FAILURE_MESSAGE);
    this.name = 'PgpSendRefusal';
  }
}

export type OutgoingKeyring = Pick<PgpKeyring, 'ownPublicKeyFor' | 'signingKeyFor' | 'encryptionKeysFor'>;

export interface OutgoingPgpOptions {
  /** What this send asked for; absent = neither encrypt nor sign. */
  request?: SendPgpRequest;
  /** Autocrypt `prefer-encrypt=mutual`: the user encrypts whenever they can. */
  preferEncrypt: boolean;
}

async function withAutocrypt(keyring: OutgoingKeyring, raw: Buffer, from: string, preferEncrypt: boolean): Promise<Buffer> {
  try {
    const own = await keyring.ownPublicKeyFor(from);
    if (!own) return raw;
    const header = buildAutocryptHeader({
      addr: from,
      preferEncrypt: preferEncrypt ? 'mutual' : 'nopreference',
      keydata: Buffer.from(own.write()),
    });
    return withHeader(raw, 'Autocrypt', header);
  } catch (error) {
    logPgpFailure(logger, 'Autocrypt header skipped', error);
    return raw;
  }
}

export function pgpOutgoingTransform(keyring: OutgoingKeyring, options: OutgoingPgpOptions): OutgoingMimeTransform {
  return async (raw, context) => {
    const from = parseAddresses(context.fromHeader)[0] ?? '';
    const withHeaderRaw = from ? await withAutocrypt(keyring, raw, from, options.preferEncrypt) : raw;
    const { encrypt = false, sign = false } = options.request ?? {};
    if (!encrypt && !sign) return withHeaderRaw;

    try {
      const signingKey = sign ? await keyring.signingKeyFor(from) : null;
      if (sign && !signingKey) throw new PgpSendRefusal('no-signing-key');
      const signingKeys = signingKey ? [signingKey] : [];
      if (!encrypt) return await signOutgoingMime(withHeaderRaw, signingKeys);

      const recipients = parseAddresses(context.recipients.join(', '));
      const inBcc = new Set(parseAddresses((context.hiddenRecipients ?? []).join(', ')));
      // Bcc people apart: their keys are not named in the message the others get.
      const shown = await keyring.encryptionKeysFor(from, recipients.filter((address) => !inBcc.has(address)));
      const hidden = inBcc.size > 0 ? await keyring.encryptionKeysFor(from, [...inBcc]) : { keys: [], missing: [] };
      if (shown.missing.length + hidden.missing.length > 0) throw new PgpSendRefusal('no-recipient-key');
      const named = new Set(shown.keys.map((key) => key.getFingerprint()));
      return await encryptOutgoingMime(withHeaderRaw, {
        encryptionKeys: shown.keys, hiddenKeys: hidden.keys.filter((key) => !named.has(key.getFingerprint())), signingKeys,
      });
    } catch (error) {
      // A recipient or sender without a key, an unreadable keyring, an
      // openpgp failure: one sentence for all of them. None clears up by
      // retrying, so none may be retried into plaintext. A key locked this
      // session is the one cause the user can act on (a prompt, not a failure
      // of the cipher): it says so, as the `locked` code, so the Outbox row
      // tells them to unlock and retry. The composer refuses such a send before
      // it is queued; this catches the ones already queued (a scheduled send
      // after a restart, a retry).
      logPgpFailure(logger, `Could not ${encrypt ? 'encrypt' : 'sign'} an outgoing message`, error);
      if (pgpFlowCode(error) === 'locked') throw new OutgoingMimeError(PGP_UNLOCK_THEN_RETRY_MESSAGE, false, 'locked');
      throw new OutgoingMimeError(PGP_FAILURE_MESSAGE, false);
    }
  };
}

/**
 * A draft of an encrypted message, encrypted to the sender's own key alone —
 * a draft has one reader. Unsigned, so saving never needs a locked key.
 *
 * Throws when there is no key for the address (`PgpKeyringError('not-found')`)
 * or the keyring or openpgp.js fails: the caller must then save nothing,
 * because the only other thing it could save is the plaintext. The caller
 * answers PGP_FAILURE_MESSAGE and logs with `logPgpFailure` — never the
 * thrown error's text, which for a library error is the library's.
 */
export async function encryptDraftMime(raw: Buffer, from: string, keyring: Pick<PgpKeyring, 'ownPublicKeyFor'>): Promise<Buffer> {
  const own = from ? await keyring.ownPublicKeyFor(from) : null;
  if (!own) throw new PgpKeyringError('not-found');
  return encryptOutgoingMime(raw, { encryptionKeys: [own] });
}
