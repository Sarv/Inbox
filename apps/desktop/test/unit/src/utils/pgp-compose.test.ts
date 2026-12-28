import { describe, expect, it } from 'vitest';

import {
  encryptToggleText,
  pgpComposeState,
  signToggleText,
  type PgpComposeInput,
} from '../../../../src/utils/pgp-compose';

/**
 * When a message goes out encrypted or signed. What this protects: a reply to
 * encrypted mail quietly going out in the clear; auto-encrypt switching on for
 * a recipient with no key; and a send request carried by users who have never
 * set OpenPGP up.
 */
const input = (over: Partial<PgpComposeInput> = {}): PgpComposeInput => ({
  defaults: { hasOwnKey: true, signByDefault: false, autoEncrypt: true },
  keys: [{ email: 'a@x.org', status: 'key', source: 'wkd', fingerprint: 'F' }],
  replyToEncrypted: false,
  encryptOverride: null,
  signOverride: null,
  ...over,
});

const none = (email: string) => ({ email, status: 'none' as const });
const unknown = (email: string) => ({ email, status: 'unknown' as const });

describe('pgpComposeState', () => {
  // Breaks: users with no key see toggles that can only fail, or send a request main must refuse.
  it('offers nothing and requests nothing without a key of your own', () => {
    for (const defaults of [null, { hasOwnKey: false, signByDefault: true, autoEncrypt: true }]) {
      const state = pgpComposeState(input({ defaults, replyToEncrypted: true, encryptOverride: true }));
      expect(state).toMatchObject({ available: false, encrypt: false, sign: false, resolving: false, request: undefined });
    }
  });

  // Breaks: a message the user (or a send refused for a locked key) asked to
  // encrypt goes out in plaintext because the From changed to an address with
  // no key, or Send was pressed before the defaults loaded — the request is
  // undefined then, which main reads as "no OpenPGP at all".
  it('flags a downgrade when encryption was asked for but nothing can carry it', () => {
    const noKey = { hasOwnKey: false, signByDefault: false, autoEncrypt: true };
    expect(pgpComposeState(input({ defaults: noKey, encryptOverride: true })).downgrade).toBe(true);
    expect(pgpComposeState(input({ defaults: null, encryptOverride: true })).downgrade).toBe(true);
    // Not asked for, explicitly turned off, or deliverable: no downgrade.
    expect(pgpComposeState(input({ defaults: noKey })).downgrade).toBe(false);
    expect(pgpComposeState(input({ defaults: noKey, encryptOverride: false })).downgrade).toBe(false);
    expect(pgpComposeState(input({ defaults: noKey, replyToEncrypted: true })).downgrade).toBe(false);
    expect(pgpComposeState(input({ encryptOverride: true })).downgrade).toBe(false);
  });

  // Breaks: auto-encrypt — the feature's whole promise of encryption without thinking about it.
  it('encrypts by itself when every recipient has a key and auto-encrypt is on', () => {
    expect(pgpComposeState(input()).request).toEqual({ encrypt: true, sign: false });
  });

  // Breaks: auto-encrypt switches on for a message one recipient could never read.
  it('does not auto-encrypt when anyone lacks a key, when keys are unknown, or with no recipients', () => {
    expect(pgpComposeState(input({ keys: [input().keys![0], none('b@x.org')] }))).toMatchObject({ encrypt: false, missing: ['b@x.org'] });
    expect(pgpComposeState(input({ keys: null }))).toMatchObject({ encrypt: false, resolving: true });
    expect(pgpComposeState(input({ keys: [] })).encrypt).toBe(false);
  });

  // Breaks: auto-encrypt ignores the user's choice to turn it off.
  it('respects auto-encrypt being off', () => {
    expect(pgpComposeState(input({ defaults: { hasOwnKey: true, signByDefault: false, autoEncrypt: false } })).encrypt).toBe(false);
  });

  // Breaks: a reply to an encrypted message goes out in the clear because one recipient has no key.
  it('keeps a reply to encrypted mail encrypted, even when a key is missing', () => {
    const state = pgpComposeState(input({ replyToEncrypted: true, keys: [none('b@x.org')] }));
    expect(state).toMatchObject({ encrypt: true, missing: ['b@x.org'] });
  });

  // Breaks: the toggles do nothing, or a default wins over what the user clicked.
  it('lets the user override both defaults', () => {
    expect(pgpComposeState(input({ encryptOverride: false })).encrypt).toBe(false);
    expect(pgpComposeState(input({ replyToEncrypted: true, encryptOverride: false })).encrypt).toBe(false);
    expect(pgpComposeState(input({ keys: [none('b@x.org')], encryptOverride: true })).encrypt).toBe(true);
    expect(pgpComposeState(input({ signOverride: true })).sign).toBe(true);
    expect(pgpComposeState(input({ defaults: { hasOwnKey: true, signByDefault: true, autoEncrypt: false }, signOverride: false })).sign).toBe(false);
  });

  // Breaks: "sign by default" on the key is ignored.
  it('signs by default when the key says so', () => {
    expect(pgpComposeState(input({ defaults: { hasOwnKey: true, signByDefault: true, autoEncrypt: false } })).sign).toBe(true);
  });
});

describe('whether Send has to wait for the keys', () => {
  const unsettled = (over: Partial<PgpComposeInput>) => pgpComposeState(input({ keys: null, ...over })).unsettled;

  // Breaks (gaps-2): Send right after typing the address goes out in the clear
  // although the recipient has a key and "Encrypt automatically" is on.
  it('waits while automatic encryption cannot tell yet', () => {
    expect(unsettled({})).toBe(true);
    expect(unsettled({ defaults: null, autoEncryptSetting: true })).toBe(true);
    // Not only the setting: an encrypted conversation, or the user's own choice.
    expect(unsettled({ defaults: null, replyToEncrypted: true })).toBe(true);
    expect(unsettled({ defaults: null, encryptOverride: true })).toBe(true);
  });

  // Breaks: mail with nothing to encrypt waits up to ten seconds, and is then questioned.
  it('never waits for a message nothing would encrypt, or once it is known', () => {
    const off = { hasOwnKey: true, signByDefault: false, autoEncrypt: false };
    expect(unsettled({ defaults: off })).toBe(false);
    expect(unsettled({ defaults: off, autoEncryptSetting: true })).toBe(false); // main's answer counts
    expect(unsettled({ defaults: null })).toBe(false);
    expect(unsettled({ defaults: null, autoEncryptSetting: true, encryptOverride: false })).toBe(false);
    expect(unsettled({ defaults: { ...off, hasOwnKey: false, autoEncrypt: true } })).toBe(false);
    expect(unsettled({ encryptOverride: false })).toBe(false);
    // Encrypted whatever the lookup says: main refuses it if a key is missing.
    expect(unsettled({ encryptOverride: true })).toBe(false);
    expect(unsettled({ replyToEncrypted: true })).toBe(false);
    expect(unsettled({ keys: [none('b@x.org')] })).toBe(false);
    expect(unsettled({ keys: [] })).toBe(false);
  });

  // Breaks (gaps-2): offline, or with the key server down, "nobody can say"
  // counts as "no key" and the message goes out in the clear without a question.
  it('waits after a lookup that failed, unless somebody is known to have no key', () => {
    expect(unsettled({ keys: [input().keys![0], unknown('b@x.org')] })).toBe(true);
    expect(unsettled({ keys: [unknown('b@x.org')], encryptOverride: false })).toBe(false);
    // One keyless recipient decides it whatever the others turn out to have.
    expect(unsettled({ keys: [unknown('b@x.org'), none('c@x.org')] })).toBe(false);
  });

  // Breaks: a plain copy of a message meant to be encrypted is written to the
  // mail server while the defaults have not loaded.
  it('says when a message was meant to be encrypted and nothing can confirm it', () => {
    const meant = (over: Partial<PgpComposeInput>) => pgpComposeState(input(over)).meantEncrypted;
    expect(meant({ defaults: null, replyToEncrypted: true })).toBe(true);
    expect(meant({ defaults: null, encryptOverride: true })).toBe(true);
    expect(meant({ defaults: null, replyToEncrypted: true, encryptOverride: false })).toBe(false);
    expect(meant({ defaults: null, autoEncryptSetting: true })).toBe(false);
    expect(meant({ replyToEncrypted: true })).toBe(false);
  });
});

describe('toggle wording', () => {
  // Breaks: the user is not told that an encrypted send will be refused, or for whom.
  it('names the recipients without a key', () => {
    const on = pgpComposeState(input({ encryptOverride: true, keys: [none('b@x.org')] }));
    expect(encryptToggleText(on)).toBe('No encryption key for b@x.org — this cannot be sent encrypted');
    const off = pgpComposeState(input({ keys: [none('b@x.org'), none('c@x.org'), none('d@x.org')] }));
    expect(encryptToggleText(off)).toBe('Encrypt (no key for b@x.org, c@x.org and 1 more)');
  });

  // Breaks: the screen tells a failed lookup from "no key" (CASA answer 4.1.4).
  it('reads the same for a lookup that failed', () => {
    for (const encryptOverride of [null, true]) {
      expect(encryptToggleText(pgpComposeState(input({ encryptOverride, keys: [unknown('b@x.org')] }))))
        .toBe(encryptToggleText(pgpComposeState(input({ encryptOverride, keys: [none('b@x.org')] }))));
    }
  });

  // Breaks: the lock's state and its label disagree.
  it('says whether the message is encrypted and signed', () => {
    expect(encryptToggleText(pgpComposeState(input()))).toBe('Encrypted — only the recipients can read it');
    // Breaks (LT-019): the composer promises that only Bob can read it, although anyone may have made "Bob's" key.
    const unproven = (email: string) => ({ email, status: 'key' as const, source: 'autocrypt' as const, fingerprint: 'F' });
    const offered = pgpComposeState(input({ keys: [input().keys![0], unproven('b@x.org')] }));
    expect(offered).toMatchObject({ encrypt: true, unconfirmed: ['b@x.org'] });
    expect(encryptToggleText(offered)).toBe('Encrypted, but nothing confirms that the key for b@x.org is theirs — it came with a mail');
    expect(encryptToggleText(pgpComposeState(input({ keys: [unproven('b@x.org')], encryptOverride: false })))).toBe('Encrypt');
    expect(encryptToggleText(pgpComposeState(input({ encryptOverride: false })))).toBe('Encrypt');
    expect(signToggleText(pgpComposeState(input({ signOverride: true })))).toBe('Signed with your OpenPGP key');
    expect(signToggleText(pgpComposeState(input()))).toBe('Sign with your OpenPGP key');
  });
});
