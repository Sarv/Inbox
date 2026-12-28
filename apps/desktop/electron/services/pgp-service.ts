/**
 * The process-wide OpenPGP keyring, wired to its real dependencies: the core
 * DB, the OS keychain, Chromium's network stack and the user's settings.
 * Everything with logic in it lives in pgp-keyring.ts, tested without Electron.
 */
import {
  OutgoingMimeError,
  createLogger,
  failureCause,
  type AutocryptSighting,
  type AutocryptSink,
  type OutgoingMimeTransform,
  type SendPgpRequest,
} from '@sarvinbox/core';
import { PGP_FAILURE_MESSAGE, readPgpPrefs, type PgpPrefs } from '@sarvinbox/core/pgp';

import { readAppSetting } from './core-db';
import { logPgpFailure } from './pgp-failure';
import { lookupPublicKey } from './pgp-key-lookup';
import { getPgpKeyStore } from './pgp-key-store';
import { PgpKeyring } from './pgp-keyring';
import { pgpOutgoingTransform } from './pgp-outgoing';
import { electronKeychain } from './pgp-secret-seal';
import { timedChromiumFetch } from './timed-fetch';

/** A key directory that has not answered in this long is treated as down. */
const LOOKUP_TIMEOUT_MS = 10_000;
const SETTINGS_KEY = 'sarvinbox-settings';

const logger = createLogger('pgp');

/** THROWS when the settings cannot be read or parsed — the keyring then asks nobody. */
export function readPgpPrefsFromSettings(read: (key: string) => string | null = readAppSetting): PgpPrefs {
  const raw = read(SETTINGS_KEY);
  return readPgpPrefs(raw === null ? null : JSON.parse(raw));
}

/** Key changes this close together are announced once: a first sync can teach hundreds of keys. */
export const KEYS_CHANGED_DELAY_MS = 300;

/** Gathers key changes into one call of `announce`, KEYS_CHANGED_DELAY_MS after the first of them. */
export function gatherKeyChanges(announce: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      announce();
    }, KEYS_CHANGED_DELAY_MS);
  };
}

let keysChangedListener: (() => void) | null = null;

/** Who is told that a key was added, changed or removed (the window, see registerPgpHandlers). */
export function onPgpKeysChanged(listener: () => void): void {
  keysChangedListener = listener;
}

let keyring: PgpKeyring | null = null;

export function getPgpKeyring(): PgpKeyring {
  const fetch = timedChromiumFetch(LOOKUP_TIMEOUT_MS);
  keyring ??= new PgpKeyring({
    store: getPgpKeyStore(),
    keychain: electronKeychain,
    lookup: (email, policy) => lookupPublicKey(email, policy, fetch),
    prefs: () => readPgpPrefsFromSettings(),
    now: () => Date.now(),
    onKeysChanged: gatherKeyChanges(() => keysChangedListener?.()),
  });
  return keyring;
}

/**
 * The MIME transform for one send. A keyring that cannot be opened (core DB
 * not ready) leaves a plain send untouched but refuses one that asked to be
 * encrypted or signed — it must never go out as plaintext instead.
 */
export function sendTransformFor(
  request: SendPgpRequest | undefined,
  deps: { keyring?: () => PgpKeyring; prefs?: () => PgpPrefs } = {},
): OutgoingMimeTransform | undefined {
  const wantsPgp = !!(request?.encrypt || request?.sign);
  let ring: PgpKeyring;
  try {
    ring = (deps.keyring ?? getPgpKeyring)();
  } catch (error) {
    logPgpFailure(logger, 'OpenPGP keyring unavailable for this send', error);
    if (!wantsPgp) return undefined;
    return async () => {
      throw new OutgoingMimeError(PGP_FAILURE_MESSAGE, false);
    };
  }
  let preferEncrypt = false;
  try {
    preferEncrypt = (deps.prefs ?? readPgpPrefsFromSettings)().autoEncrypt;
  } catch {
    // Unreadable settings: advertise no preference rather than guess one.
  }
  return pgpOutgoingTransform(ring, { request, preferEncrypt });
}

/**
 * The sink an account's sync engine hands Autocrypt headers to. Fire-and-
 * forget: ingest never waits on a key parse, and a keyring that cannot open or
 * a header that fails to parse costs a log line, never the message.
 */
export function autocryptSink(
  keyringFor: () => Pick<PgpKeyring, 'recordAutocrypt'> = getPgpKeyring,
): AutocryptSink {
  return (sighting: AutocryptSighting) => {
    // The kind of failure only: the sighting is a correspondent's address and
    // key, and the error (a key parse, a store write) can quote either.
    const warn = (error: unknown) => logger.warn(`Autocrypt header not recorded: ${failureCause(error)}`);
    try {
      keyringFor().recordAutocrypt(sighting).catch(warn);
    } catch (error) {
      warn(error);
    }
  };
}

/** Wire an account's sync engine to the keyring (beside attachReputation). */
export function attachAutocrypt(engine: { setAutocryptSink(fn: AutocryptSink): void }): void {
  engine.setAutocryptSink(autocryptSink());
}
