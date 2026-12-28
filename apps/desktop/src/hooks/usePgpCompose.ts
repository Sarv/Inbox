import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { readAppSettings } from '../utils/app-settings';
import {
  pgpComposeState,
  type PgpChoice,
  type PgpComposeDefaults,
  type PgpComposeState,
  type RecipientKeyStatus,
} from '../utils/pgp-compose';
import { addressOfEntry } from '../utils/recipient-text';

/** Wait for typing to pause before looking recipients' keys up — a lookup can reach the network (WKD). */
export const RECIPIENT_LOOKUP_DEBOUNCE_MS = 400;
/** How long Send waits for the keys before it asks. */
export const KEYS_WAIT_MS = 10_000;
/** The defaults could not be read: when to try again, twice as long each time (every refusal is a line in app.log). */
const DEFAULTS_RETRY_MS = 2_000;
const DEFAULTS_RETRY_MAX_MS = 60_000;
/** While the user keeps waiting for a lookup that failed: when to ask again. */
const LOOKUP_RETRY_MS = 2_000;

const NO_PGP: PgpComposeDefaults = { hasOwnKey: false, signByDefault: false, autoEncrypt: false };

// An unreadable answer is "nobody can say": never "everyone has a key", and
// never "no key", which would let the message go out in the clear.
const unknownFor = (emails: string[]): RecipientKeyStatus[] => emails.map((email) => ({ email, status: 'unknown' }));

export interface PgpComposeControls {
  state: PgpComposeState;
  toggleEncrypt: () => void;
  toggleSign: () => void;
  /**
   * Before a send: resolves true as soon as it is settled whether this message
   * goes out encrypted (`state.unsettled`), at once for a user without
   * automatic encryption. False when the composer closed first. It never
   * settles by itself just because time ran out or a lookup failed: see `waiting`.
   */
  settled: () => Promise<boolean>;
  /**
   * A send is waiting in `settled`: 'asking' once it took KEYS_WAIT_MS, or once
   * the lookup failed again. 'missing' when waiting brings nothing: it is to be
   * encrypted, and somebody it goes to has no key (`state.missing`).
   */
  waiting: 'checking' | 'asking' | 'missing' | null;
  keepWaiting: () => void;
  /** The user goes back to the message; the waiting send is off. */
  cancelSend: () => void;
  /** The user's answer to 'asking' and 'missing'; the waiting send goes on. */
  sendUnencrypted: () => void;
  /** The user said that this message goes without encryption. */
  plainChosen: boolean;
  /** What a composer that brings this message back starts with (`restored`): what is on, and what the user switched off. */
  choice: PgpChoice;
}

/**
 * The composer's OpenPGP state over the bridge: the sender's defaults, and
 * which recipients have a key.
 *
 * Recipients are looked up only once the sender is known to have a key of
 * their own. A lookup can ask the recipient's mail domain for a key (WKD),
 * which tells that domain someone is writing to the address — not something
 * to do on behalf of a user who has never set up encryption.
 *
 * `restored` is what the message had when it was sent, or when the app closed: a
 * composer brought back starts with exactly those toggles, as the user's own
 * choice. What it leaves out follows the defaults.
 */
export function usePgpCompose(
  fromEmail: string | undefined,
  recipients: string[],
  replyToEncrypted: boolean,
  restored?: PgpChoice,
): PgpComposeControls {
  const [defaults, setDefaults] = useState<PgpComposeDefaults | null>(null);
  const [resolved, setResolved] = useState<{ forList: string; keys: RecipientKeyStatus[] } | null>(null);
  const [encryptOverride, setEncryptOverride] = useState<boolean | null>(restored?.encrypt ?? null);
  const [signOverride, setSignOverride] = useState<boolean | null>(restored?.sign ?? null);

  useEffect(() => {
    let cancelled = false;
    setDefaults(null);
    if (!fromEmail) {
      setDefaults(NO_PGP);
      return undefined;
    }
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = DEFAULTS_RETRY_MS;
    // Defaults that cannot be read are not "no key": the message might have
    // to be encrypted, so they stay unknown and are asked for again.
    const load = (): Promise<void> => window.electronAPI.pgp
      .composeDefaults(fromEmail)
      .then((result) => (result.success ? result.data : null), () => null)
      .then((loaded) => {
        if (cancelled) return;
        if (loaded) {
          setDefaults(loaded);
          return;
        }
        retry = setTimeout(() => void load(), delay);
        delay = Math.min(delay * 2, DEFAULTS_RETRY_MAX_MS);
      });
    void load();
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [fromEmail]);

  // One string per recipient set, so a re-render with an equal list is not a new lookup.
  // The addresses alone: a name may hold the comma they are joined with ("Doe, Jane").
  const recipientList = useMemo(
    () => [...new Set(recipients.map(addressOfEntry).filter(Boolean))].sort().join(','),
    [recipients],
  );
  const hasOwnKey = defaults?.hasOwnKey === true;

  // How often a key was added, changed or removed while this composer was open
  // (Settings, a mail that brought one), and at which count the last lookup began.
  const [keyChanges, setKeyChanges] = useState(0);
  const keyChangesNow = useRef(0);
  const lookedUpAt = useRef(0);
  keyChangesNow.current = keyChanges;
  useEffect(() => window.electronAPI.pgp.onKeysChanged?.(() => setKeyChanges((count) => count + 1)), []);

  // The lookup under way; null when none is, or its recipients are not these any more.
  const lookup = useRef<symbol | null>(null);
  const lookUp = useCallback((...retryFailed: [true?]) => {
    const mine = lookup.current = Symbol('lookup');
    lookedUpAt.current = keyChangesNow.current;
    const emails = recipientList.split(',');
    window.electronAPI.pgp
      .resolveRecipients(emails, ...retryFailed)
      .then((result) => (result.success ? result.data : unknownFor(emails)), () => unknownFor(emails))
      .then((keys) => {
        if (lookup.current !== mine) return;
        lookup.current = null;
        setResolved({ forList: recipientList, keys });
      });
  }, [recipientList]);

  useEffect(() => {
    if (!hasOwnKey) return undefined;
    if (!recipientList) {
      setResolved({ forList: recipientList, keys: [] });
      return undefined;
    }
    const timer = setTimeout(lookUp, RECIPIENT_LOOKUP_DEBOUNCE_MS);
    return () => {
      lookup.current = null;
      clearTimeout(timer);
    };
  }, [hasOwnKey, recipientList, lookUp]);

  // Keys found for an older recipient list say nothing about this one.
  const keys = resolved?.forList === recipientList ? resolved.keys : null;

  // Keys have changed since: the answers on screen, "no key" above all, may be
  // old. A lookup under way is left to finish, then these are asked for again.
  useEffect(() => {
    if (hasOwnKey && recipientList && keys && !lookup.current && lookedUpAt.current !== keyChanges) lookUp();
  }, [hasOwnKey, recipientList, keys, resolved, keyChanges, lookUp]);
  // The sender's own key may have been made or removed as well. A failure leaves what is known.
  useEffect(() => {
    if (!fromEmail || keyChanges === 0) return undefined;
    let cancelled = false;
    window.electronAPI.pgp.composeDefaults(fromEmail).then((result) => {
      if (!cancelled && result.success) setDefaults(result.data);
    }, () => { /* what is known stays */ });
    return () => { cancelled = true; };
  }, [fromEmail, keyChanges]);
  const state = pgpComposeState({
    defaults,
    keys,
    replyToEncrypted,
    encryptOverride,
    signOverride,
    autoEncryptSetting: defaults === null && readAppSettings().pgpAutoEncrypt,
  });

  const [waiting, setWaiting] = useState<PgpComposeControls['waiting']>(null);
  const waitingSend = useRef<((goAhead: boolean) => void) | null>(null);
  // Not settled either while it is to be encrypted and somebody has no key, or
  // may have none: main would refuse it, with the composer closed by then.
  const undecided = state.unsettled || (state.encrypt && (state.resolving || state.missing.length > 0));
  const unsettled = useRef(undecided);
  unsettled.current = undecided;
  const noKeyForSure = state.encrypt && keys?.some((key) => key.status === 'none') === true;
  // The answer to 'missing' was to send it in the clear.
  const inTheClear = useRef(false);
  // The user chose to keep waiting, and how often the lookup was made again since.
  const patient = useRef(false);
  const retries = useRef(0);
  // Whether this Send has looked once more for a key nobody had when it was pressed.
  const lookedOnSend = useRef(false);
  const settled = useCallback((): Promise<boolean> => {
    if (!unsettled.current) return Promise.resolve(true);
    patient.current = false;
    retries.current = 0;
    inTheClear.current = false;
    lookedOnSend.current = false;
    setWaiting('checking');
    return new Promise((resolve) => { waitingSend.current = resolve; });
  }, []);
  const finishWaiting = useCallback((goAhead: boolean) => {
    setWaiting(null);
    waitingSend.current?.(goAhead);
    waitingSend.current = null;
  }, []);
  useEffect(() => {
    if (!waiting) return;
    // Asked about somebody without a key, the user may take them out instead: the
    // message they are changing must not leave by itself.
    if (!undecided) finishWaiting(waiting !== 'missing' || inTheClear.current);
    else if (!noKeyForSure || lookup.current) return;
    else if (waiting === 'checking' && !lookedOnSend.current) {
      // The answer may be older than the key: look once more before saying that there is none.
      lookedOnSend.current = true;
      lookUp(true);
    } else setWaiting('missing');
  }, [waiting, undecided, noKeyForSure, resolved, finishWaiting, lookUp]);
  const someMissing = useRef(false);
  someMissing.current = state.missing.length > 0;
  useEffect(() => {
    if (waiting !== 'checking') return undefined;
    // Waited once already, and it is still the same people: more of it is no choice.
    const timer = setTimeout(() => setWaiting(patient.current && someMissing.current ? 'missing' : 'asking'), KEYS_WAIT_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  // A lookup that failed is made again at once: it may have failed long ago.
  // Failed again, more waiting alone brings nothing, so the user is asked —
  // unless they said to keep waiting, and then it goes on until the time is up.
  useEffect(() => {
    if (waiting !== 'checking' || !hasOwnKey || !keys?.some((key) => key.status === 'unknown') || lookup.current) return undefined;
    if (retries.current > 0 && !patient.current) {
      setWaiting('asking');
      return undefined;
    }
    const timer = setTimeout(() => {
      retries.current += 1;
      lookUp(true);
    }, retries.current > 0 ? LOOKUP_RETRY_MS : 0);
    return () => clearTimeout(timer);
  }, [waiting, hasOwnKey, keys, lookUp]);
  // Closed while waiting: the message is a draft now, and must not go out.
  useEffect(() => () => waitingSend.current?.(false), []);
  const keepWaiting = useCallback(() => {
    patient.current = true;
    retries.current = 0;
    setWaiting('checking');
  }, []);
  const cancelSend = useCallback(() => finishWaiting(false), [finishWaiting]);
  const sendUnencrypted = useCallback(() => {
    inTheClear.current = true;
    setEncryptOverride(false);
  }, []);

  const toggleEncrypt = useCallback(() => setEncryptOverride(!state.encrypt), [state.encrypt]);
  const toggleSign = useCallback(() => setSignOverride(!state.sign), [state.sign]);
  const choice: PgpChoice = { encrypt: state.encrypt || (encryptOverride ?? undefined), sign: state.sign || (signOverride ?? undefined) };
  return { state, toggleEncrypt, toggleSign, settled, waiting, keepWaiting, cancelSend, sendUnencrypted, plainChosen: encryptOverride === false, choice };
}
