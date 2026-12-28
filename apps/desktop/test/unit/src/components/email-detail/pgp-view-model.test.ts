import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { describe, expect, it, vi } from 'vitest';

import {
  PGP_FAILURE_HINT,
  pgpBadge,
  pgpFailureView,
  shortFingerprint,
  unlockLockedKeys,
  type PgpSignatureView,
} from '../../../../../src/components/email-detail/pgp-view-model';

/**
 * The reader's OpenPGP wording. What this protects, above all: a green
 * "Signed" on mail whose signature was made by someone other than the sender
 * — the badge is the one thing a phisher would most like to borrow.
 */
const signature = (over: Partial<PgpSignatureView> = {}): PgpSignatureView => ({
  status: 'valid',
  signerEmails: ['gee@example.org'],
  signerFingerprint: '0123456789ABCDEF0123456789ABCDEF01234567',
  fromMatches: true,
  signerTrust: 'vouched',
  ...over,
});

describe('pgpBadge', () => {
  // Breaks: a correctly signed message from the sender loses its green badge.
  it('is good only for a valid signature that names From', () => {
    expect(pgpBadge(false, signature())).toMatchObject({ tone: 'good', label: 'Signed' });
    expect(pgpBadge(true, signature())).toMatchObject({ tone: 'good', label: 'Encrypted · Signed' });
  });

  // Breaks: an attacker's own valid signature on a spoofed From reads as "signed by the sender".
  it('is neutral for a valid signature by another key', () => {
    expect(pgpBadge(false, signature({ fromMatches: false }))).toMatchObject({
      tone: 'neutral',
      label: 'Signed by another key',
      detail: expect.stringContaining('gee@example.org'),
    });
  });

  // Breaks (LT-006): a forged mail that brings its own key along is shown as signed by the contact,
  // or the reader is not told how to find out whose key it is.
  it.each(['unproven', 'conflicting', undefined] as const)('is never good for a key nobody vouched for (%s)', (signerTrust) => {
    for (const wasEncrypted of [false, true]) {
      const badge = pgpBadge(wasEncrypted, signature({ signerTrust }))!;
      expect(badge.tone).toBe('neutral');
      expect(badge.label).toBe(wasEncrypted ? 'Encrypted · Signed, unverified' : 'Signed, unverified');
      expect(badge.detail).toContain('89AB CDEF 0123 4567');
      expect(badge.detail).toContain('gee@example.org');
      expect(badge.detail).toContain('Settings → Encryption');
      expect(badge.detail.includes('not the key you know')).toBe(signerTrust === 'conflicting');
    }
  });

  // Breaks: a tampered message shows no warning.
  it('is bad for an invalid signature', () => {
    expect(pgpBadge(true, signature({ status: 'invalid' }))).toMatchObject({ tone: 'bad', label: 'Encrypted · Bad signature' });
  });

  // Breaks: a signature we cannot check reads as verified, or names nobody.
  it('says an unknown key cannot be checked, naming the key when there is no address', () => {
    expect(pgpBadge(false, signature({ status: 'unknown-key', signerEmails: undefined }))).toMatchObject({
      tone: 'neutral',
      detail: expect.stringContaining('key 89AB CDEF 0123 4567'),
    });
    expect(
      pgpBadge(false, signature({ status: 'unknown-key', signerEmails: undefined, signerFingerprint: undefined }))?.detail,
    ).toContain('an unknown key');
  });

  // Breaks: an unsigned plain message grows a badge, or an encrypted one loses its lock.
  it('shows the lock alone for unsigned encrypted mail and nothing for unsigned plain mail', () => {
    expect(pgpBadge(true, signature({ status: 'none' }))).toMatchObject({ tone: 'good', label: 'Encrypted' });
    expect(pgpBadge(false, signature({ status: 'none' }))).toBeNull();
  });
});

describe('shortFingerprint', () => {
  // Breaks: users compare the wrong part of the fingerprint.
  it('groups the last 16 hex digits in fours', () => {
    expect(shortFingerprint('0123456789ABCDEF0123456789ABCDEF01234567')).toBe('89AB CDEF 0123 4567');
    expect(shortFingerprint('ABCDEF')).toBe('ABCD EF');
    expect(shortFingerprint(undefined)).toBe('');
  });
});

describe('pgpFailureView', () => {
  // Breaks: a locked key shows no way to unlock, or its guidance varies.
  it('offers unlock for a locked key, with fixed guidance', () => {
    expect(pgpFailureView('locked', PGP_FAILURE_MESSAGE)).toEqual({
      title: 'Your key is locked',
      detail: 'Enter the passphrase of your OpenPGP key to read this message. It stays unlocked until you quit.',
      canUnlock: true,
      canRetry: false,
    });
  });

  // Changed deliberately (CASA 4.1.4): no-key, bad-data and unavailable used to have titles and
  // guidance of their own (and only unavailable offered a retry); main now sends one code for all.
  // Breaks: a failed open looks different by cause — a title, a hint or a
  // retry button that appears for one cause and not another tells whoever
  // crafted the message how far decryption got — or the user loses the one
  // pointer to the fix for a key they have not added.
  it('shows every other failure the same way: one title, main\'s sentence, one fixed hint, a retry', () => {
    expect(pgpFailureView('failed', PGP_FAILURE_MESSAGE)).toEqual({
      title: 'Encrypted message',
      detail: PGP_FAILURE_MESSAGE,
      hint: PGP_FAILURE_HINT,
      canUnlock: false,
      canRetry: true,
    });
    expect(PGP_FAILURE_HINT).toBe("If it was encrypted to a key you haven't added, import that key in Settings → Encryption.");
  });
});

describe('unlockLockedKeys', () => {
  // Changed deliberately: it used to resolve to how many keys it opened, which callers read as
  // success or failure — wrong both ways (see PgpUnlockForm's recheck).
  // Breaks: the passphrase is tried on keys that are already open, only on the
  // first locked one, or one key's refusal stops the others being tried.
  it('tries every locked key, whichever of them refuses', async () => {
    const unlock = vi.fn(async (fingerprint: string) => {
      if (fingerprint === 'A') throw new Error('bridge hiccup');
      return { success: fingerprint === 'B' };
    });
    const api = {
      listOwnKeys: async () => ({
        success: true,
        data: [
          { fingerprint: 'A', unlocked: false },
          { fingerprint: 'B', unlocked: false },
          { fingerprint: 'C', unlocked: true },
        ],
      }),
      unlock,
    };
    await expect(unlockLockedKeys(api, 'pass')).resolves.toBeUndefined();
    expect(unlock.mock.calls.map(([fingerprint]) => fingerprint)).toEqual(['A', 'B']);
  });

  // Breaks: an unreadable key list throws instead of leaving the caller's re-check to decide.
  it('tries nothing when the keys cannot be listed', async () => {
    const unlock = vi.fn();
    await expect(unlockLockedKeys({ listOwnKeys: async () => ({ success: false }), unlock }, 'pass')).resolves.toBeUndefined();
    expect(unlock).not.toHaveBeenCalled();
  });
});
