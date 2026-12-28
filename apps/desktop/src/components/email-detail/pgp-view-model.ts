/**
 * What the reader says about an OpenPGP message — pure, so every wording and
 * tone decision is tested without a DOM.
 *
 * The one rule that matters: a green "signed" is only ever shown for a valid
 * signature by a key that names the From address AND that somebody vouched for
 * (`signerTrust`): imported or confirmed by the user, from a key directory, or
 * from a mail the sender's domain vouched for. A good signature by some other
 * key, or by a key that only an unproven mail brought along, is real but proves
 * nothing about the sender, so it reads neutral.
 */
import type { PgpSignatureView, PgpViewResult } from '../../../electron/services/pgp-reader';

export type { PgpSignatureView, PgpViewResult };

export type PgpBadgeTone = 'good' | 'neutral' | 'bad';

export interface PgpBadge {
  tone: PgpBadgeTone;
  label: string;
  /** One sentence for the tooltip. */
  detail: string;
}

/** Group a fingerprint's tail the way GnuPG prints it, so a user can compare it by eye. */
export const shortFingerprint = (fingerprint?: string): string => {
  const tail = (fingerprint ?? '').slice(-16);
  return Array.from({ length: Math.ceil(tail.length / 4) }, (_, group) => tail.slice(group * 4, group * 4 + 4)).join(' ');
};

const signerOf = (signature: PgpSignatureView): string =>
  signature.signerEmails?.[0] ?? (signature.signerFingerprint ? `key ${shortFingerprint(signature.signerFingerprint)}` : 'an unknown key');

/** Where the user confirms a key, for the two lines below. */
const CONFIRM_KEY = 'Compare the key with them, then confirm it in Settings → Encryption.';

/** A valid signature that names From, by how far the key itself can be believed. */
function signedByFrom(signature: PgpSignatureView, join: (part: string) => string): PgpBadge {
  if (signature.signerTrust === 'vouched') {
    return { tone: 'good', label: join('Signed'), detail: `Signed by ${signerOf(signature)}. The message has not been changed since.` };
  }
  const key = shortFingerprint(signature.signerFingerprint);
  return {
    tone: 'neutral',
    label: join('Signed, unverified'),
    detail: signature.signerTrust === 'conflicting'
      ? `Signed with the key ${key}. This is not the key you know for ${signerOf(signature)}, and nothing confirms that it is theirs. ${CONFIRM_KEY}`
      : `Signed with the key ${key}, which came with a mail. Nothing confirms that it belongs to ${signerOf(signature)}. ${CONFIRM_KEY}`,
  };
}

/** The badge for an opened message. Null when there is nothing to say (plain, unsigned). */
export function pgpBadge(wasEncrypted: boolean, signature: PgpSignatureView): PgpBadge | null {
  const lock = wasEncrypted ? 'Encrypted' : null;
  const join = (part: string) => (lock ? `${lock} · ${part}` : part);
  switch (signature.status) {
    case 'valid':
      return signature.fromMatches
        ? signedByFrom(signature, join)
        : {
            tone: 'neutral',
            label: join('Signed by another key'),
            detail: `The signature is valid, but it was made by ${signerOf(signature)}, which does not match the sender.`,
          };
    case 'invalid':
      return { tone: 'bad', label: join('Bad signature'), detail: 'The signature does not match. The message was changed after it was signed, or the signature is forged.' };
    case 'unknown-key':
      return {
        tone: 'neutral',
        label: join('Signed, unverified'),
        detail: `Signed by ${signerOf(signature)}, but you do not have that public key, so the signature cannot be checked.`,
      };
    case 'none':
      return lock ? { tone: 'good', label: lock, detail: 'Only you and the other recipients could read this message.' } : null;
  }
}

export type PgpOpenFailureCode = Extract<PgpViewResult, { ok: false }>['code'];

/**
 * The unlock prompt's fixed words — the reader's (a message encrypted to a
 * locked key) and the composer's (a send that must be signed with one). They
 * never vary with why an unlock failed: that is always PGP_FAILURE_MESSAGE.
 */
export const PGP_LOCKED_TITLE = 'Your key is locked';
export const PGP_UNLOCK_TO_READ = 'Enter the passphrase of your OpenPGP key to read this message. It stays unlocked until you quit.';
export const PGP_UNLOCK_TO_SIGN = 'Enter the passphrase of your OpenPGP key to sign this message, then send it again. It stays unlocked until you quit.';

/**
 * The one line of guidance under EVERY failure to open, whatever the cause —
 * so the user is still pointed at the fix for a key they have not added,
 * without the screen telling that cause apart from the others.
 */
export const PGP_FAILURE_HINT = "If it was encrypted to a key you haven't added, import that key in Settings → Encryption.";

export interface PgpFailureView {
  title: string;
  detail: string;
  /** Fixed guidance under the sentence, the same for every failure. */
  hint?: string;
  /** Unlock with a passphrase. */
  canUnlock: boolean;
  canRetry: boolean;
}

/**
 * What the reader shows for a message that did not open. A locked key is a
 * prompt, with fixed guidance; every other failure looks exactly the same —
 * the same title, main's one sentence (PGP_FAILURE_MESSAGE), the same line of
 * guidance and a retry — whether the key was missing, the ciphertext damaged
 * or tampered with, or the source unreachable (CASA 4.1.4: what the user sees
 * must not tell causes apart).
 */
export function pgpFailureView(code: PgpOpenFailureCode, error: string): PgpFailureView {
  if (code === 'locked') return { title: PGP_LOCKED_TITLE, detail: PGP_UNLOCK_TO_READ, canUnlock: true, canRetry: false };
  return { title: 'Encrypted message', detail: error, hint: PGP_FAILURE_HINT, canUnlock: false, canRetry: true };
}

/** The two bridge calls unlocking needs — injected so the loop is tested without Electron. */
export interface PgpUnlockApi {
  listOwnKeys: () => Promise<{ success: boolean; data?: { fingerprint: string; unlocked: boolean }[] }>;
  unlock: (fingerprint: string, passphrase: string) => Promise<{ success: boolean; error?: string }>;
}

/**
 * Try the passphrase on every locked own key. The reader does not know which
 * key a message was encrypted to until one opens it, and asking the user to
 * pick a fingerprint is asking them a question they cannot answer.
 *
 * Says nothing about success: whether the key a message or a send NEEDS is
 * open now is for the caller to check afterwards. Counting keys got both
 * wrong — a key unlocked elsewhere left nothing locked (read as failure: a
 * dead end), and the passphrase of some other key read as success (the
 * prompt closed, and the send was refused again).
 */
export async function unlockLockedKeys(api: PgpUnlockApi, passphrase: string): Promise<void> {
  const listed = await api.listOwnKeys();
  const locked = (listed.data ?? []).filter((key) => !key.unlocked);
  await Promise.allSettled(locked.map((key) => api.unlock(key.fingerprint, passphrase)));
}
