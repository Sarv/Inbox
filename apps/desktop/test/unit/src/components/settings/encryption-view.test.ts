import { describe, expect, it } from 'vitest';

import {
  canConfirmKey,
  confirmKeyQuestion,
  keyAddressChoices,
  keySourceLabel,
  keyWarnings,
  localDate,
  protectionText,
} from '../../../../../src/components/settings/encryption-view';

/**
 * The Encryption tab's wording. What this protects: a revoked or expired key
 * shown as fine to use, a key's protection misreported (a passphrase key
 * claiming the keychain holds it), and a key offered for an address the user
 * does not own — or not offered for an alias they do.
 */
describe('encryption-view', () => {
  // Breaks: a revoked key looks usable, or a healthy key carries a scary badge.
  it('lists a key’s warnings most serious first, and none for a healthy key', () => {
    expect(keyWarnings({ isRevoked: true, isExpired: true, unlocked: false })).toEqual(['Revoked', 'Expired', 'Locked']);
    expect(keyWarnings({ isRevoked: false, isExpired: false, unlocked: true })).toEqual([]);
    // A contact key has no lock state at all — it is never "Locked".
    expect(keyWarnings({ isRevoked: false, isExpired: true })).toEqual(['Expired']);
  });

  // Breaks: a Linux user with no keyring is told no passphrase is needed.
  it('says truthfully where a key’s secret lives', () => {
    expect(protectionText('keychain')).toContain('has not been verified');
    expect(protectionText('keychain', 'encrypted')).toContain('Saved with encryption');
    expect(protectionText('passphrase')).toContain('passphrase');
    expect(protectionText('passphrase')).not.toContain('keychain');
  });

  // Actual saved metadata, rather than current key-store access, establishes
  // whether saved key data is unprotected. Aggregated status cannot identify
  // the particular affected key, so the row must not imply every key is exposed.
  it('reports confirmed unprotected key data and says how to protect affected keys', () => {
    const text = protectionText('keychain', 'unprotected');
    expect(text).toContain('Some saved OpenPGP key data is unprotected');
    expect(text).not.toContain('Protected by');
    expect(text).toContain('back up the secret key, then import that backup with its passphrase');
    // A passphrase key is protected whatever the keychain is.
    expect(protectionText('passphrase', 'unprotected')).toBe(protectionText('passphrase'));
    expect(protectionText('keychain', 'unknown')).toContain('has not been verified');
  });

  // Breaks: a key fetched from a third-party server looks like one the user imported.
  it('names every key source', () => {
    expect(keySourceLabel('manual')).toBe('Imported by you');
    // Breaks (LT-006, LT-019): a key anyone may have sent looks like one the sender's domain vouched for;
    // or a key learned before the app asked is said to come from a mail nobody vouched for, which may be wrong.
    expect(keySourceLabel('autocrypt')).toBe('From a mail (Autocrypt), not confirmed');
    expect(keySourceLabel('autocrypt-verified')).toBe('From their mail (Autocrypt)');
    expect((['manual', 'wkd', 'keyserver', 'autocrypt-verified', 'autocrypt'] as const).filter(canConfirmKey)).toEqual(['autocrypt']);
    expect(keySourceLabel('wkd')).toContain('WKD');
    expect(keySourceLabel('keyserver')).toContain('keys.openpgp.org');
  });

  // Breaks: the user is asked to compare a key by half of its fingerprint, which a forger can match.
  it('asks for the whole fingerprint, in readable groups', () => {
    const question = confirmKeyQuestion({ email: 'gee@example.org', fingerprint: '0123456789ABCDEF0123456789ABCDEF01234567' });
    expect(question).toContain('gee@example.org');
    expect(question).toContain('0123 4567 89AB CDEF 0123 4567 89AB CDEF 0123 4567');
  });

  // Breaks: a missing expiry renders as "Invalid Date" or the epoch.
  it('renders a UTC timestamp as a local date, and nothing for none', () => {
    expect(localDate(null)).toBe('');
    expect(localDate('2026-03-15T12:00:00.000Z')).toContain('2026');
  });

  // Breaks: an alias cannot get a key, or the same address is offered twice.
  it('offers every account address and alias once, in account order', () => {
    expect(
      keyAddressChoices([
        { email: 'me@work.example', identities: ['sales@work.example', 'ME@work.example'] },
        { email: 'me@home.example' },
      ]),
    ).toEqual(['me@work.example', 'sales@work.example', 'me@home.example']);
    expect(keyAddressChoices([])).toEqual([]);
  });
});
