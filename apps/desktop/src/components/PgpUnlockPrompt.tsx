import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { LockKeyhole } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';

import { PGP_LOCKED_TITLE, PGP_UNLOCK_TO_SIGN, unlockLockedKeys } from './email-detail/pgp-view-model';

/** The amber OpenPGP notice: the reader's failure box, and the unlock prompt. */
export function PgpNotice({ title, detail, hint, children }: { title: string; detail: string; hint?: string; children?: ReactNode }) {
  return (
    <div className="rounded-lg border border-amber-500/40 bg-amber-500/[0.07] p-4 dark:bg-amber-400/[0.10]" role="alert">
      <div className="flex items-start gap-3">
        <LockKeyhole className="mt-0.5 h-5 w-5 flex-shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-amber-700 dark:text-amber-300">{title}</div>
          <p className="mt-1 text-xs text-muted-foreground break-words">{detail}</p>
          {hint && <p className="mt-1 text-xs text-muted-foreground break-words" data-pgp-hint>{hint}</p>}
          {children}
        </div>
      </div>
    </div>
  );
}

export interface PgpUnlockFormProps {
  /**
   * After the passphrase was tried on every locked key: is the key THIS
   * screen needs open now? (The reader re-opens its message; the composer asks
   * main whether its From address's key is still locked.) Not "did some key
   * open": that read a key unlocked elsewhere as a failure, and another key's
   * passphrase as success.
   */
  recheck: () => Promise<boolean>;
  /** Called once `recheck` says the key is open. */
  onUnlocked?: () => void;
  /** Off where the user may be typing something else as the form appears. */
  autoFocus?: boolean;
}

/**
 * The passphrase form, tried on every locked own key. Whatever went wrong — a
 * passphrase that opened nothing, or only some other key, a key list that
 * would not load, a bridge that rejected — the one OpenPGP sentence (CASA
 * 4.1.4: no "wrong passphrase" as opposed to anything else), and the form
 * stays for another try.
 */
export function PgpUnlockForm({ recheck, onUnlocked, autoFocus = true }: PgpUnlockFormProps) {
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!passphrase || busy) return;
    setBusy(true);
    setError(null);
    try {
      await unlockLockedKeys(window.electronAPI.pgp, passphrase);
      if (await recheck()) {
        setPassphrase('');
        onUnlocked?.();
      } else {
        setError(PGP_FAILURE_MESSAGE);
      }
    } catch {
      setError(PGP_FAILURE_MESSAGE);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="mt-3 flex flex-wrap items-center gap-2">
      <input
        type="password"
        autoFocus={autoFocus}
        value={passphrase}
        onChange={(event) => setPassphrase(event.target.value)}
        placeholder="Key passphrase"
        aria-label="Key passphrase"
        className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-sm"
      />
      <button
        type="submit"
        disabled={!passphrase || busy}
        className="h-8 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground disabled:opacity-50"
      >
        {busy ? 'Unlocking…' : 'Unlock'}
      </button>
      {error && <p className="w-full text-xs text-red-600 dark:text-red-400">{error}</p>}
    </form>
  );
}

/** "Your key is locked", fixed guidance, and the passphrase form — the reader's prompt and the composer's. */
export function PgpUnlockPrompt({ detail, ...form }: PgpUnlockFormProps & { detail: string }) {
  return (
    <PgpNotice title={PGP_LOCKED_TITLE} detail={detail}>
      <PgpUnlockForm {...form} />
    </PgpNotice>
  );
}

/**
 * The composer's unlock prompt, for a composer reopened because main refused
 * its send: the send asked to be signed with a key still locked this session
 * (the `locked` code — the only cause main names). It closes once main says
 * the key for `fromEmail` — the address this composer sends as — is open;
 * then the user presses Send again.
 */
export function PgpSendUnlockPrompt({ fromEmail, onUnlocked }: { fromEmail: string | undefined; onUnlocked: () => void }) {
  const recheck = async () => {
    const locked = await window.electronAPI.pgp.signingKeyLocked(fromEmail ?? '');
    return locked.success && locked.data === false;
  };
  return (
    <div className="border-b border-border px-4 py-2" data-pgp-send-unlock>
      <PgpUnlockPrompt detail={PGP_UNLOCK_TO_SIGN} recheck={recheck} onUnlocked={onUnlocked} />
    </div>
  );
}
