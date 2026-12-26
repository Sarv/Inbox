import type { AntivirusSetupStatus } from '@sarvinbox/core';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { AttachmentScannerSummary } from '../../utils/attachment-scan-failures';
import { ScannerPrivacyTerms } from '../antivirus/ScannerPrivacyTerms';
import { SARV_SCANNER_EXTENSION_ID, SARV_SCANNER_ORIGIN, useSarvScannerSignIn } from '../antivirus/useSarvScannerSignIn';
import { ProviderIcon } from '../onboarding/ProviderIcon';

import { ScannerHealth } from './ScannerHealth';

const label = (account: { name?: string; email: string }) => account.name && account.name !== account.email ? `${account.name} (${account.email})` : account.email;

/**
 * Security → Antivirus: the one place attachment scanning is set up, shown only
 * while the Sarv scanner extension is on. Signing in is the same browser sign-in
 * as onboarding (Sarv OAuth, then the scanner's terms, then consent). Until
 * someone signs in, the extension scans, warns and blocks nothing.
 *
 * Every screen drawn here is the app's own: the extension's code never sees the
 * sign-in, the scanning credential or the consent.
 */
export function AntivirusTab() {
  const api = window.electronAPI?.antivirus;
  const [setup, setSetup] = useState<AntivirusSetupStatus | null>(null);
  const [suppressed, setSuppressed] = useState<string[]>([]);
  const [scanner, setScanner] = useState<AttachmentScannerSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [mailbox, setMailbox] = useState<string | null>(null);
  const mounted = useRef(true);
  const signIn = useSarvScannerSignIn(mailbox);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      if (!api) throw new Error('Antivirus setup is unavailable in this app. Update Inbox.');
      const [response, warnings, scanners] = await Promise.all([
        api.getSetup(SARV_SCANNER_EXTENSION_ID),
        api.getUnscannedWarningPreferences?.().catch(() => undefined),
        api.listScanners?.().catch(() => undefined),
      ]);
      if (!mounted.current) return;
      if (!response.success || !response.data) throw new Error(response.error || 'Could not read antivirus setup.');
      setSetup(response.data);
      setScanner((scanners?.success && scanners.data?.find(item => item.extensionId === SARV_SCANNER_EXTENSION_ID)) || null);
      setSuppressed(warnings?.success && warnings.data ? warnings.data.suppressedAccountIds : []);
      setMailbox(current => current && response.data!.accounts?.some(account => account.id === current) ? current
        // Signing in again: start from a mailbox that was already approved.
        : response.data!.accounts?.find(account => response.data!.allowedAccountIds.includes(account.id))?.id ?? response.data!.accounts?.[0]?.id ?? null);
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : 'Could not read antivirus setup.');
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  const accounts = setup?.accounts ?? [];
  // Main replaces a refused sign-in only for the Sarv scanner; another
  // scanner's setup, refused or not, stays until it is turned off.
  const rejected = Boolean(setup?.signInRejected && !setup.savedCredentialsLocked && setup.endpoint === SARV_SCANNER_ORIGIN);
  const signedIn = Boolean(setup?.configured && !setup.savedCredentialsLocked && !rejected);
  const setUpBefore = Boolean(setup?.configured || setup?.savedCredentialsLocked);
  const unusable = scanner !== null && !(scanner.available && scanner.granted);
  const sessionOnly = setup?.credentialStorage === 'session';
  const mailboxAccount = accounts.find(account => account.id === mailbox);

  const connect = async () => {
    setError('');
    const probed = await signIn.connect();
    if (probed && mounted.current) setSetup(current => ({ ...probed, accounts: probed.accounts ?? current?.accounts }));
  };
  const enable = async () => {
    const saved = await signIn.enable();
    if (saved && mounted.current) await load();
  };

  return (
    <div className="w-full max-w-3xl space-y-6 p-6" aria-busy={loading || Boolean(signIn.busy)}>
      <header className="flex items-center gap-3">
        <ProviderIcon id="sarv" />
        <div>
          <h2 className="text-lg font-semibold">Sarv Antivirus</h2>
          <p className="text-sm text-muted-foreground">{!setup ? 'Scanning of attachments before you view, open or save them.' : <>
            Attachments {signedIn && !unusable ? 'are' : 'can be'} scanned at {setup.endpoint || SARV_SCANNER_ORIGIN} before you view, open or save them{signedIn && !unusable ? '' : ', once scanning is set up'}.
          </>}</p>
        </div>
      </header>

      {setup?.savedCredentialsLocked && <p role="status" aria-label="Saved scanner sign-in" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm leading-relaxed text-amber-900 dark:text-amber-100">Saved scanner sign-in is locked. Sign in again for this session, or unlock the system keychain. Your saved scanner settings will be kept.</p>}
      {rejected && <p role="status" aria-label="Refused scanner sign-in" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm leading-relaxed text-amber-900 dark:text-amber-100">The scanner no longer accepts your saved sign-in; it may have expired. Sign in with Sarv again to go on scanning. Until then, attachments from approved mailboxes cannot be scanned and stay blocked.</p>}
      {unusable && <p role="alert" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm leading-relaxed text-amber-900 dark:text-amber-100">{scanner.granted
        ? 'The antivirus extension is turned on but could not be loaded, so attachments cannot be scanned. Reinstall it, or turn it off, on the Extensions page.'
        : 'The antivirus extension is turned on but does not have permission to scan attachments. Review it on the Extensions page.'}</p>}
      {sessionOnly && <section role="status" aria-label="Scanner credential storage" className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-900 dark:text-amber-100">
        <h3 className="font-semibold">Scanner sign-in lasts for this session</h3>
        <p className="leading-relaxed">Without system-keychain storage, your scanner credential stays only in app memory and is never saved to disk. Sign in again after quitting Inbox.</p>
      </section>}

      {loading && !setup ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />Checking antivirus setup…</p>
      ) : !setup ? (
        // Not known is not "off", and not "no mail accounts": what went wrong is said below.
        <button type="button" onClick={() => { void load(); }} className="rounded-md border border-border px-3 py-2 text-sm hover:bg-muted">Try again</button>
      ) : signedIn ? (
        <ScanningOn setup={setup} suppressed={suppressed} onChanged={load} onError={setError} />
      ) : (
        <section aria-label="Sign in to Sarv Antivirus" className="space-y-4 rounded-xl border border-border bg-muted/20 p-5">
          <p className="text-sm leading-relaxed text-muted-foreground">{setUpBefore ? '' : 'Scanning is off. Nothing is sent to the scanner and attachments open as usual until you sign in. '}Sign in with Sarv in your browser, review the scanner’s privacy terms, then approve sharing for one mailbox. Inbox then creates a scanning credential valid for 90 days.</p>
          {accounts.length === 0 ? (
            <p className="text-sm text-muted-foreground">Add a mail account before turning on scanning.</p>
          ) : (
            <label className="block text-sm">Mailbox to protect
              <select value={mailbox ?? ''} disabled={Boolean(signIn.busy)} onChange={event => setMailbox(event.target.value)}
                className="mt-1 w-full rounded-md border border-border bg-background px-3 py-2">
                {accounts.map(account => <option key={account.id} value={account.id}>{label(account)}</option>)}
              </select>
            </label>
          )}
          {signIn.challenge ? (
            <>
              <ScannerPrivacyTerms setup={setup} mailbox={mailboxAccount?.email || ''} />
              <label className="flex items-start gap-3 text-sm leading-relaxed"><input type="checkbox" checked={signIn.consent} disabled={Boolean(signIn.busy)} onChange={event => signIn.setConsent(event.target.checked)} className="mt-1 shrink-0" /><span>I agree to send attachments I view, open or download from {mailboxAccount?.email || 'this mailbox'} to {setup?.operator} under these privacy terms. Email body scanning stays off.</span></label>
              <button type="button" disabled={!signIn.consent || Boolean(signIn.busy)} onClick={() => { void enable(); }} className="flex items-center justify-center gap-2 rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">{signIn.busy === 'saving' ? <><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />Turning on scanning…</> : 'Turn on scanning'}</button>
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" disabled={Boolean(signIn.busy) || !mailbox} onClick={() => { void connect(); }} className="flex items-center justify-center gap-2 rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50">{signIn.busy === 'connecting' ? <><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />Waiting for browser sign-in…</> : 'Sign in with Sarv'}</button>
              {signIn.busy === 'connecting' && <button type="button" onClick={signIn.cancel} className="text-sm text-primary underline underline-offset-2">Cancel sign-in</button>}
            </div>
          )}
        </section>
      )}

      {setUpBefore && setup && <>
        <ScannerHealth extensionId={SARV_SCANNER_EXTENSION_ID} setup={setup} lastFailure={scanner?.lastFailure ?? null} onChecked={load} />
        <TurnOffScanning onChanged={load} onError={setError} />
      </>}

      {(error || signIn.error) && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error || signIn.error}</p>}
    </div>
  );
}

/**
 * Scanning is on: which mailboxes share attachments, changing that list and the
 * warnings the user hid. Changing the list asks the
 * scanner again with the saved credential, so the terms shown are current, and
 * needs fresh consent, as every change of what is shared does.
 */
function ScanningOn({ setup, suppressed, onChanged, onError }: {
  setup: AntivirusSetupStatus;
  suppressed: string[];
  onChanged(): Promise<void>;
  onError(message: string): void;
}) {
  const api = window.electronAPI.antivirus;
  const accounts = setup.accounts ?? [];
  const [review, setReview] = useState<{ challenge: string; setup: AntivirusSetupStatus } | null>(null);
  const [selected, setSelected] = useState<string[]>(setup.allowedAccountIds);
  const [allowBody, setAllowBody] = useState(setup.allowBody);
  const [consent, setConsent] = useState(false);
  const [bodyConsent, setBodyConsent] = useState(false);
  const [busy, setBusy] = useState<'reviewing' | 'saving' | 'warnings' | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const run = async (state: NonNullable<typeof busy>, work: () => Promise<void>) => {
    setBusy(state); onError('');
    try { await work(); }
    catch (failure) { if (mounted.current) onError(failure instanceof Error ? failure.message : 'Something went wrong. Try again.'); }
    finally { if (mounted.current) setBusy(null); }
  };

  const startReview = () => run('reviewing', async () => {
    // No credential passed: the scanner is asked with the saved one.
    const response = await api.probe(SARV_SCANNER_EXTENSION_ID, setup.endpoint || SARV_SCANNER_ORIGIN);
    if (!response.success || !response.data) throw new Error(response.error || 'Could not reach the scanner. Try again.');
    if (mounted.current) { setReview(response.data); setConsent(false); setBodyConsent(false); }
  });
  const save = () => run('saving', async () => {
    if (!review) return;
    const response = await api.configure(SARV_SCANNER_EXTENSION_ID, { challenge: review.challenge, allowedAccountIds: selected, allowBody, attachmentConsent: consent, bodyConsent });
    if (!response.success) throw new Error(response.error || 'Could not save the approved mailboxes. Try again.');
    if (mounted.current) setReview(null);
    await onChanged();
  });
  const showWarnings = (accountId: string) => run('warnings', async () => {
    const response = await api.resetUnscannedWarningPreference(accountId);
    if (!response.success) throw new Error('Could not restore antivirus warnings. Try again.');
    await onChanged();
  });

  const canSave = Boolean(review && selected.length > 0 && consent && (!allowBody || bodyConsent) && !busy);
  const hidden = accounts.filter(account => suppressed.includes(account.id));
  return (
    <div className="space-y-6">
      <section aria-label="Scanning status" className="space-y-3 rounded-xl border border-border p-5">
        <p className="flex items-center gap-2 text-sm font-medium text-primary"><CheckCircle2 aria-hidden="true" className="h-4 w-4" />Scanning is on</p>
        <p className="text-sm text-muted-foreground">Attachments from these mailboxes are scanned before you view, open or save them. Other mailboxes warn before showing an unscanned attachment.</p>
        <ul className="space-y-1 text-sm">
          {accounts.filter(account => setup.allowedAccountIds.includes(account.id)).map(account => <li key={account.id} className="break-all">{label(account)}</li>)}
        </ul>
        {setup.allowBody && <p className="text-xs text-muted-foreground">Email text can be scanned when you choose it for a message.</p>}
        {!review && <button type="button" disabled={Boolean(busy)} onClick={() => { void startReview(); }} className="rounded-md border border-border px-3 py-2 text-sm hover:bg-muted disabled:opacity-50">{busy === 'reviewing' ? 'Checking the scanner…' : 'Change approved mailboxes'}</button>}
      </section>

      {review && (
        <section aria-label="Change approved mailboxes" className="space-y-4 rounded-xl border border-border p-5">
          <ScannerPrivacyTerms setup={review.setup} mailbox={accounts.filter(account => selected.includes(account.id)).map(account => account.email).join(', ') || 'None selected'} />
          <fieldset disabled={Boolean(busy)} className="space-y-2 text-sm">
            <legend className="mb-2 font-medium">Mailboxes that share attachments with the scanner</legend>
            {accounts.map(account => (
              <label key={account.id} className="flex items-start gap-2">
                <input type="checkbox" checked={selected.includes(account.id)} onChange={event => {
                  setSelected(ids => event.target.checked ? [...ids, account.id] : ids.filter(id => id !== account.id));
                  setConsent(false); setBodyConsent(false);
                }} />
                <span className="break-all">{label(account)}</span>
              </label>
            ))}
          </fieldset>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={consent} disabled={Boolean(busy)} onChange={event => setConsent(event.target.checked)} /><span>I agree to send attachments I view, open or download from the mailboxes above to {review.setup.operator || 'this scanner'} under these privacy terms.</span></label>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={allowBody} disabled={Boolean(busy)} onChange={event => { setAllowBody(event.target.checked); setBodyConsent(false); }} /><span>Allow email body scanning when I choose it for a message</span></label>
          {allowBody && <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={bodyConsent} disabled={Boolean(busy)} onChange={event => setBodyConsent(event.target.checked)} /><span>I separately agree to share email body text with this scanner. Each body scan still requires my explicit choice.</span></label>}
          <div className="flex gap-2">
            <button type="button" disabled={!canSave} onClick={() => { void save(); }} className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50">{busy === 'saving' ? 'Saving…' : 'Save mailboxes'}</button>
            <button type="button" disabled={busy === 'saving'} onClick={() => { setReview(null); setSelected(setup.allowedAccountIds); setAllowBody(setup.allowBody); }} className="rounded-md border border-border px-4 py-2 text-sm">Cancel</button>
          </div>
        </section>
      )}

      {hidden.length > 0 && (
        <section aria-label="Missing-setup warnings" className="space-y-2 rounded-xl border border-border bg-muted/30 p-5 text-sm">
          <h3 className="font-medium">Hidden warnings</h3>
          <p className="text-xs text-muted-foreground">You chose not to be warned before viewing, opening or downloading unscanned attachments from these mailboxes.</p>
          {hidden.map(account => (
            <div key={account.id} className="flex items-center justify-between gap-3">
              <span className="min-w-0 break-all">{label(account)}</span>
              <button type="button" disabled={Boolean(busy)} aria-label={`Show antivirus warnings again for ${account.email}`} onClick={() => { void showWarnings(account.id); }} className="shrink-0 text-xs text-primary underline underline-offset-2 disabled:opacity-50">Show warnings again</button>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

/** The way out, offered whenever a sign-in is saved: also when it is locked or refused, which would otherwise keep blocking. */
function TurnOffScanning({ onChanged, onError }: { onChanged(): Promise<void>; onError(message: string): void }) {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const turnOff = async () => {
    setBusy(true); onError('');
    try {
      const response = await window.electronAPI.antivirus.disable(SARV_SCANNER_EXTENSION_ID);
      if (!response.success) throw new Error(response.error || 'Could not turn off scanning. Try again.');
      if (mounted.current) await onChanged();
    } catch (failure) {
      if (mounted.current) onError(failure instanceof Error ? failure.message : 'Could not turn off scanning. Try again.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <section aria-label="Turn off scanning" className="space-y-2 text-sm">
      <p className="text-muted-foreground">Turning scanning off removes the saved scanner sign-in. Attachments then open without scanning or warnings until you sign in again.</p>
      <button type="button" disabled={busy} onClick={() => { void turnOff(); }} className="rounded-md border border-destructive/40 px-3 py-2 text-destructive hover:bg-destructive/10 disabled:opacity-50">{busy ? 'Turning off…' : 'Turn off scanning'}</button>
    </section>
  );
}
