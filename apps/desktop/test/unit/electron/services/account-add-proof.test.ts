import { accountIdFor } from '@sarvinbox/core';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  ADD_PROOF_TTL_MS,
  clearVerifiedAccounts,
  noteVerifiedAccount,
  takeVerifiedAccount,
} from '../../../../electron/services/account-add-proof';

// What breaks if this file fails: the one exception to "only configured
// accounts get a mailbox database". An account being ADDED is activated before
// its registry row exists; main allows that only on its own proof that the
// account just signed in. A proof that is reusable, never expires, or names the
// wrong account lets the window create databases for ids nobody added.

const T0 = 1_780_000_000_000;
const ID = accountIdFor('new@example.com', 'imap.example.com');

beforeEach(() => clearVerifiedAccounts());

describe('account add proofs', () => {
  // Breaks: adding an account — the id the add flow mints must match the one
  // the probe recorded (same address and host, any spelling the id ignores).
  it('names the account the add flow mints for that address and host', () => {
    noteVerifiedAccount('New@Example.com', 'IMAP.example.com', T0);
    expect(takeVerifiedAccount(ID, T0 + 1)).toBe(true);
  });

  // Breaks: one sign-in admitting any number of activations (each a new DB).
  it('admits ONE activation', () => {
    noteVerifiedAccount('new@example.com', 'imap.example.com', T0);
    expect(takeVerifiedAccount(ID, T0)).toBe(true);
    expect(takeVerifiedAccount(ID, T0)).toBe(false);
  });

  // Breaks: a sign-in from long ago still opening a database today.
  it('expires', () => {
    noteVerifiedAccount('new@example.com', 'imap.example.com', T0);
    expect(takeVerifiedAccount(ID, T0 + ADD_PROOF_TTL_MS + 1)).toBe(false);
    // …and an expired proof is gone, not waiting for a clock that runs back.
    expect(takeVerifiedAccount(ID, T0)).toBe(false);
    noteVerifiedAccount('new@example.com', 'imap.example.com', T0);
    expect(takeVerifiedAccount(ID, T0 + ADD_PROOF_TTL_MS)).toBe(true);
  });

  // Breaks: a proof from a clock that ran backwards (or a forged timestamp) is honoured.
  it('refuses a proof dated in the future', () => {
    noteVerifiedAccount('new@example.com', 'imap.example.com', T0 + 60_000);
    expect(takeVerifiedAccount(ID, T0)).toBe(false);
  });

  // Breaks (multi-account): a sign-in to one server admits the same address on another.
  it('is bound to the host as well as the address', () => {
    noteVerifiedAccount('new@example.com', 'imap.example.com', T0);
    expect(takeVerifiedAccount(accountIdFor('new@example.com', 'imap.other.example'), T0)).toBe(false);
    expect(takeVerifiedAccount(accountIdFor('other@example.com', 'imap.example.com'), T0)).toBe(false);
    expect(takeVerifiedAccount(ID, T0)).toBe(true);
  });

  // Breaks: a malformed probe config records a proof for a junk id.
  it.each([[undefined, 'imap.example.com'], ['new@example.com', undefined], ['', 'imap.example.com'], ['new@example.com', '  '], [7, 'h']])(
    'records nothing for username %j and host %j',
    (username, host) => {
      noteVerifiedAccount(username, host, T0);
      expect(takeVerifiedAccount(accountIdFor('default', ''), T0)).toBe(false);
      expect(takeVerifiedAccount(accountIdFor('new@example.com', ''), T0)).toBe(false);
    },
  );

  // Breaks: an unbounded map of proofs grows with every probe.
  it('keeps a bounded number of proofs, dropping the oldest', () => {
    for (let i = 0; i < 20; i++) noteVerifiedAccount(`u${i}@example.com`, 'imap.example.com', T0);
    expect(takeVerifiedAccount(accountIdFor('u0@example.com', 'imap.example.com'), T0)).toBe(false);
    expect(takeVerifiedAccount(accountIdFor('u19@example.com', 'imap.example.com'), T0)).toBe(true);
  });
});
