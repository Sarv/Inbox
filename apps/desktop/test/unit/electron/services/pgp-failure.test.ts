import { createLogger, getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { PgpKeyError, PgpOpenError } from '@sarvinbox/core/pgp';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ safeStorage: {} }));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { lockedSigningKeyFor, logPgpFailure, pgpFlowCode } from '../../../../electron/services/pgp-failure';
import { PgpKeyringError, type PgpKeyring } from '../../../../electron/services/pgp-keyring';
import { SealError } from '../../../../electron/services/pgp-secret-seal';

/**
 * How main handles an OpenPGP failure (CASA 4.1.4). What this protects: an
 * error's message reaching app.log; a cause other than the two prompts
 * becoming a code the renderer can tell apart; and the locked-signing-key
 * check that lets the composer ask for a passphrase before a send is queued.
 */

describe('logPgpFailure', () => {
  // Breaks: a library message, an address or a path in an error reaches app.log.
  it('writes the context, then class and code, and never the message', () => {
    const SENTINEL = 'sentinel-failure@example.org';
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const logger = createLogger('pgp-test');
      logPgpFailure(logger, 'Could not open', Object.assign(new PgpKeyringError('locked'), { message: `The key for ${SENTINEL} is locked` }));
      logPgpFailure(logger, 'Could not sign', new TypeError(`Session key decryption failed for ${SENTINEL}`));
      expect(logs.lines).toEqual([
        "[WARN] [pgp-test] Could not open { name: 'PgpKeyringError', code: 'locked' }",
        "[WARN] [pgp-test] Could not sign { name: 'TypeError' }",
      ]);
      expect(logs.containing(SENTINEL)).toEqual([]);
    } finally {
      logs.stop();
    }
  });
});

describe('pgpFlowCode', () => {
  // Breaks: the renderer can no longer offer the unlock or passphrase prompt — or can tell any other cause apart.
  it('names only the two prompts', () => {
    expect(pgpFlowCode(new PgpOpenError('locked'))).toBe('locked');
    expect(pgpFlowCode(new PgpKeyringError('locked'))).toBe('locked');
    expect(pgpFlowCode(new PgpKeyringError('passphrase-required'))).toBe('passphrase-required');
    for (const error of [
      new PgpOpenError('no-key'),
      new PgpOpenError('bad-data'),
      new PgpKeyringError('not-found'),
      new PgpKeyError('bad-passphrase'),
      new SealError('keychain-unavailable'),
      Object.assign(new Error('x'), { code: 'locked' }),
      'locked',
    ]) {
      expect(pgpFlowCode(error)).toBeUndefined();
    }
  });
});

describe('lockedSigningKeyFor', () => {
  const SIGN = { encrypt: false, sign: true };
  const ringThat = (signingKeyFor: (email: string) => Promise<unknown>) => {
    const spy = vi.fn(signingKeyFor);
    return { spy, keyring: () => ({ signingKeyFor: spy }) as unknown as PgpKeyring };
  };

  // Breaks: a send signed with a key locked this session is queued anyway and
  // fails after the undo window, when the composer is gone and cannot offer
  // the passphrase prompt.
  it('answers locked for a signed send whose key is locked, asking about the From address', async () => {
    const ring = ringThat(async () => { throw new PgpKeyringError('locked'); });
    expect(await lockedSigningKeyFor({ encrypt: true, sign: true }, 'Me <Me@Example.org>', ring.keyring)).toBe('locked');
    // The address as the send writes it; the keyring normalizes it (as for the send itself).
    expect(ring.spy).toHaveBeenCalledWith('Me@Example.org');
  });

  // Breaks: an unsigned send asks the keyring for a private key it does not
  // need — unsealing it through the keychain for nothing. (The send handler
  // always supplies an address — the alias, the SMTP identity or the
  // account's — so an empty one is only a guard here.)
  it('does not ask about a send that is not signed, or an empty address', async () => {
    const ring = ringThat(async () => { throw new PgpKeyringError('locked'); });
    expect(await lockedSigningKeyFor(undefined, 'me@example.org', ring.keyring)).toBeNull();
    expect(await lockedSigningKeyFor({ encrypt: true, sign: false }, 'me@example.org', ring.keyring)).toBeNull();
    expect(await lockedSigningKeyFor(SIGN, '', ring.keyring)).toBeNull();
    expect(ring.spy).not.toHaveBeenCalled();
  });

  // Breaks (CASA 4.1.4): a cause other than a locked key becomes a code the
  // composer can tell apart, or blocks the send here with nothing to act on.
  // Those are the send's to fail, with the one sentence.
  it.each([
    ['a usable key', async () => ({})],
    ['no key for the address', async () => null],
    ['a missing key', async () => { throw new PgpKeyringError('not-found'); }],
    ['a keychain that will not open', async () => { throw new SealError('keychain-unavailable'); }],
    ['an unreadable key', async () => { throw new PgpKeyError('bad-key'); }],
    ['an unreadable keyring', async () => { throw new Error('db closed'); }],
  ])('answers null for %s', async (_name, signingKeyFor) => {
    expect(await lockedSigningKeyFor(SIGN, 'me@example.org', ringThat(signingKeyFor).keyring)).toBeNull();
  });

  // Breaks: a keyring that cannot even be built throws into the send handler instead of letting the send decide.
  it('answers null when the keyring cannot be opened', async () => {
    expect(await lockedSigningKeyFor(SIGN, 'me@example.org', () => { throw new Error('core DB not open'); })).toBeNull();
  });
});
