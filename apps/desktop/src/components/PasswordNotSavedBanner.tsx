import { KeyRound, Loader2, RotateCw } from 'lucide-react';
import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useEmailStore } from '../store/email-store';

import { BannerBar } from './BannerBar';

/**
 * A password the user typed this session that the vault in main refused to
 * save: the registry could not be read, the keychain was locked, or an add's
 * sign-in proof had expired and signing in again failed. The account works
 * until the app quits, then asks for the password again — so the user is told
 * now, and can try again while the password is still in memory (it used to
 * be lost with nothing said).
 *
 * Names the account (the first, and how many more); "Try again" re-sends every
 * entry, and a save that succeeds removes its entry, so the banner goes once
 * all are saved. Dismissing hides it; the passwords stay unsaved.
 */
export function PasswordNotSavedBanner() {
  const { accounts, entries, retry, dismiss } = useEmailStore(
    useShallow((s) => ({ accounts: s.accounts, entries: s.secretsNotSaved, retry: s.retrySecretSaves, dismiss: s.dismissSecretsNotSaved })),
  );
  const [retrying, setRetrying] = useState(false);
  // An entry for an account that is gone has nothing left to tell.
  const listed = accounts ?? [];
  const shown = (entries ?? []).filter((entry) => listed.some((a) => a.id === entry.accountId));
  if (shown.length === 0) return null;

  const first = shown[0];
  const email = listed.find((a) => a.id === first.accountId)?.email || 'this account';
  const what = first.kind === 'smtp' ? 'sending password' : 'password';
  const more = shown.length - 1;

  const handleRetry = async () => {
    setRetrying(true);
    try { await retry(); } finally { setRetrying(false); }
  };

  return (
    <BannerBar
      tone="warning"
      icon={<KeyRound className="h-4 w-4" />}
      dismissTitle="Dismiss (the password stays unsaved: Sarv Inbox asks for it again after a restart)"
      onDismiss={dismiss}
      actions={
        <button
          onClick={() => { void handleRetry(); }}
          disabled={retrying}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-md hover:bg-amber-500/20 font-medium transition-colors flex-shrink-0 disabled:opacity-50"
        >
          {retrying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCw className="h-3.5 w-3.5" />}
          {retrying ? 'Saving…' : 'Try again'}
        </button>
      }
    >
      <span className="font-semibold">The {what} for {email} could not be saved on this device.</span>{' '}
      <span className="opacity-90">It works until Sarv Inbox quits, then you will be asked for it again.</span>
      {first.detail && <>{' '}<span className="opacity-90">{first.detail}</span></>}
      {more > 0 && <>{' '}<span className="opacity-70">{more === 1 ? 'One more password was' : `${more} more passwords were`} not saved either.</span></>}
    </BannerBar>
  );
}
