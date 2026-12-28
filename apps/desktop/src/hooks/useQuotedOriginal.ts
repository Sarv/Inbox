import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { openEncryptedMessage, withOpenedBody, type MaybeEncrypted, type OpenedMessage } from '../utils/encrypted-message';

interface Quotable extends MaybeEncrypted {
  cleanBody: string | null;
  rawBody: string | null;
}

export interface QuotedOriginal<T> {
  /** The message to quote. Null while an encrypted one is being opened, and when it does not open. */
  message: T | null;
  status: 'ready' | 'opening' | 'locked' | 'failed';
  /** The message is encrypted, so its words may only go on encrypted unless the user says otherwise. */
  encrypted: boolean;
  /** The same message for a save that may begin before it is open. Rejects when it does not open. */
  whole: () => Promise<T>;
  /** Try again; true once it is open. */
  reopen: () => Promise<boolean>;
  /** Goes up with every new try, for whoever needs the files inside too. */
  attempt: number;
}

/**
 * The message under a reply or a forward, as it can be quoted.
 *
 * The stored row of an encrypted message holds only a placeholder. Quoted as it
 * was, a forward went out with the words "Encrypted message", without the text
 * and the files its sender had just read. So such a message is opened again
 * here; the caller decides what a message that does not open means for it.
 */
export function useQuotedOriginal<T extends Quotable>(source: T | undefined): QuotedOriginal<T> {
  const encrypted = source?.pgpStatus === 'encrypted';
  const key = encrypted ? `${source.id}\u0001${source.accountId ?? ''}` : '';
  const [attempt, setAttempt] = useState(0);
  const [opened, setOpened] = useState<{ key: string; result: OpenedMessage } | null>(null);
  const latest = useRef(source);
  latest.current = source;

  useEffect(() => {
    if (!key || !latest.current) return undefined;
    let cancelled = false;
    // The last answer stays until the new one is there: the unlock prompt would
    // go, and with it what it says about a passphrase that did not open it.
    void openEncryptedMessage(latest.current).then((result) => { if (!cancelled) setOpened({ key, result }); });
    return () => { cancelled = true; };
  }, [key, attempt]);

  const result = opened?.key === key ? opened.result : null;
  const message = useMemo(() => {
    if (!source || !encrypted) return source ?? null;
    return result?.ok ? withOpenedBody(source, result) : null;
  }, [source, encrypted, result]);

  const whole = async (): Promise<T> => {
    if (message) return message;
    const now = source ? await openEncryptedMessage(source) : null;
    if (!source || !now?.ok) throw new Error(PGP_FAILURE_MESSAGE);
    return withOpenedBody(source, now);
  };
  const reopen = useCallback(async () => {
    // One opening: the effect of the new try joins this one.
    setAttempt((value) => value + 1);
    return latest.current ? (await openEncryptedMessage(latest.current)).ok : false;
  }, []);

  const status = message || !encrypted ? 'ready' : result && !result.ok ? result.code : 'opening';
  return { message, status, encrypted, whole, reopen, attempt };
}
