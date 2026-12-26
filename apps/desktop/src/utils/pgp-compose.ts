/**
 * Whether a message being written goes out encrypted and/or signed — pure, so
 * every rule is tested without a composer.
 *
 *  - Nothing is possible without a key of the sender's own: no key, no toggles,
 *    and the send carries no OpenPGP request at all.
 *  - Encryption turns itself on when every recipient has a key (the user's
 *    "auto-encrypt" preference), and always for a reply to encrypted mail — a
 *    conversation that started private stays private unless the user says so.
 *  - Signing follows the key's "sign by default" setting.
 *  - A choice the user made with a toggle beats every default.
 *
 * Encrypting to a recipient with no key is never silently downgraded: the
 * toggle stays on, the toolbar names who is missing, the composer asks before
 * it closes (usePgpCompose `settled`), and main refuses the send.
 */
import type { SendPgpRequest } from '@sarvinbox/core';

import type { PgpComposeDefaults } from '../../electron/ipc/pgp-handlers';
import type { RecipientKeyStatus } from '../../electron/services/pgp-keyring';

export type { PgpComposeDefaults, RecipientKeyStatus };

/**
 * What was decided about encrypting and signing one message, for a composer that
 * is brought back (Undo, a refused send, a restart). Left out: nobody decided,
 * and the defaults do. `encrypt: false` is only ever the user's own "no".
 */
export interface PgpChoice {
  encrypt?: boolean;
  sign?: boolean;
}

export interface PgpComposeInput {
  /** Null until they have loaded. */
  defaults: PgpComposeDefaults | null;
  /** Keys for the current recipients, `unknown` for a lookup that failed; null while they are being looked up. */
  keys: RecipientKeyStatus[] | null;
  replyToEncrypted: boolean;
  /** The user's own choice, when they made one. */
  encryptOverride: boolean | null;
  signOverride: boolean | null;
  /** The "Encrypt automatically" setting as the window knows it, for as long as `defaults` has not loaded. */
  autoEncryptSetting?: boolean;
}

export interface PgpComposeState {
  /** The sender has a key, so the toggles are shown. */
  available: boolean;
  encrypt: boolean;
  sign: boolean;
  /** Recipients with no key. One whose lookup failed is named here too: both read the same (CASA 4.1.4). */
  missing: string[];
  /** Recipients whose key only a mail nobody vouched for brought: it may not be theirs. Absent: none. */
  unconfirmed?: string[];
  resolving: boolean;
  /** What the send carries; undefined when OpenPGP is not in play. */
  request: SendPgpRequest | undefined;
  /**
   * Encryption was asked for — the user's toggle, or the request a send
   * refused for a locked key restored — but nothing can carry it now: the From
   * address has no key (an alias swapped for the primary), or its defaults
   * have not loaded. The composer must not send: the request would be
   * undefined, and the mail would go out in plaintext.
   */
  downgrade: boolean;
  /**
   * This message may have to go out encrypted, and nothing says yet whether it
   * can: the defaults have not loaded, or the recipients' keys are still being
   * looked up, or a lookup failed. Send waits for it (usePgpCompose `settled`).
   * Never set for a message no setting, conversation or choice would encrypt,
   * nor once a recipient is known to have no key: that alone decides it.
   */
  unsettled: boolean;
  /**
   * It was meant to be encrypted (the user's choice, an encrypted conversation
   * or draft) and the defaults have not loaded, so `encrypt` cannot say so. No
   * plain copy of it may be written meanwhile.
   */
  meantEncrypted: boolean;
}

export function pgpComposeState(input: PgpComposeInput): PgpComposeState {
  const available = input.defaults?.hasOwnKey === true;
  const keys = input.keys ?? [];
  const missing = keys.filter((key) => key.status !== 'key').map((key) => key.email);
  const unconfirmed = keys.filter((key) => key.status === 'key' && key.source === 'autocrypt').map((key) => key.email);
  const everyoneHasKey = input.keys !== null && keys.length > 0 && missing.length === 0;
  const keysKnown = input.keys !== null && (keys.every((key) => key.status !== 'unknown') || keys.some((key) => key.status === 'none'));
  const encryptByDefault = input.replyToEncrypted || (input.defaults?.autoEncrypt === true && everyoneHasKey);
  const encrypt = available && (input.encryptOverride ?? encryptByDefault);
  const defaultsLoaded = input.defaults !== null;
  const autoEncrypt = input.defaults?.autoEncrypt ?? input.autoEncryptSetting === true;
  const mayEncrypt = input.encryptOverride ?? (input.replyToEncrypted || autoEncrypt);
  const sign = available && (input.signOverride ?? input.defaults?.signByDefault === true);
  return {
    available,
    encrypt,
    sign,
    missing,
    unconfirmed,
    resolving: available && input.keys === null,
    request: available ? { encrypt, sign } : undefined,
    downgrade: !available && input.encryptOverride === true,
    unsettled: defaultsLoaded ? available && mayEncrypt && !encrypt && !keysKnown : mayEncrypt,
    meantEncrypted: !defaultsLoaded && (input.encryptOverride ?? input.replyToEncrypted),
  };
}

/** Whom a sentence names: the first two, and how many more. */
export const listed = (emails: string[]): string =>
  emails.length > 2 ? `${emails.slice(0, 2).join(', ')} and ${emails.length - 2} more` : emails.join(' and ');

/** The lock's tooltip and label. */
export function encryptToggleText(state: PgpComposeState): string {
  if (state.encrypt && state.missing.length > 0) {
    return `No encryption key for ${listed(state.missing)} — this cannot be sent encrypted`;
  }
  if (state.encrypt && state.unconfirmed?.length) {
    return `Encrypted, but nothing confirms that the key for ${listed(state.unconfirmed)} is theirs — it came with a mail`;
  }
  if (state.encrypt) return 'Encrypted — only the recipients can read it';
  if (state.missing.length > 0) return `Encrypt (no key for ${listed(state.missing)})`;
  return 'Encrypt';
}

/** The signature toggle's tooltip and label. */
export const signToggleText = (state: PgpComposeState): string =>
  state.sign ? 'Signed with your OpenPGP key' : 'Sign with your OpenPGP key';
