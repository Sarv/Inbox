import type { AntivirusSetupStatus } from '@sarvinbox/core';
import { useEffect, useRef, useState } from 'react';

/** The bundled scanner extension and the one scanner a Sarv sign-in connects to. */
const SARV_SCANNER_EXTENSION_ID = 'clamav-scan';
const SARV_SCANNER_ORIGIN = 'https://av.sarv.com';

/**
 * How a scanner is connected. `sarv`: Sarv Scanner through the browser sign-in
 * (OAuth, the same flow as onboarding); the window never sees a credential.
 * `manual`: any scanner by address, with an optional credential typed here,
 * handed to main and cleared at once.
 */
type ScannerMethod = 'sarv' | 'manual';

/** Mounted by the app, outside every extension frame. */
export function AntivirusSetupModal() {
  const [extensionId, setExtensionId] = useState<string | null>(null);
  useEffect(() => window.electronAPI?.antivirus?.onOpenSetup(({ extensionId: id }) => {
    if (typeof id === 'string' && id) setExtensionId(id);
  }), []);
  return extensionId ? <AntivirusSetupDialog key={extensionId} extensionId={extensionId} onClose={() => setExtensionId(null)} /> : null;
}

export function AntivirusSetupDialog({ extensionId, onClose }: { extensionId: string; onClose(): void }) {
  const [setup, setSetup] = useState<AntivirusSetupStatus | null>(null);
  const [endpoint, setEndpoint] = useState('');
  const offersSarv = extensionId === SARV_SCANNER_EXTENSION_ID;
  const [method, setMethod] = useState<ScannerMethod>(offersSarv ? 'sarv' : 'manual');
  const [credential, setCredential] = useState('');
  const [challenge, setChallenge] = useState<string | null>(null);
  const [oauthAccountId, setOAuthAccountId] = useState<string | null>(null);
  const [savedCredentialsLocked, setSavedCredentialsLocked] = useState(false);
  // The scanner refused the saved credential this session (main's answer, not a guess).
  const [savedSignInRejected, setSavedSignInRejected] = useState(false);
  const [selectedAccounts, setSelectedAccounts] = useState<string[]>([]);
  const [allowBody, setAllowBody] = useState(false);
  const [attachmentConsent, setAttachmentConsent] = useState(false);
  const [bodyConsent, setBodyConsent] = useState(false);
  const [busy, setBusy] = useState<'loading' | 'probing' | 'connecting' | 'saving' | 'disabling' | null>('loading');
  const [error, setError] = useState('');
  const [suppressedWarningAccounts, setSuppressedWarningAccounts] = useState<string[]>([]);
  const [resettingWarningAccount, setResettingWarningAccount] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const activeRef = useRef(true);
  const oauthTransaction = useRef(false);
  const oauthGeneration = useRef(0);
  const api = window.electronAPI?.antivirus;
  const sessionOnly = setup?.credentialStorage === 'session';
  // Mirrors main's rule (antivirus-oauth-service `replaceable`): a Sarv sign-in
  // may set scanning up where none is, or replace a saved Sarv sign-in that is
  // locked or that Sarv refused. A working setup, and any other scanner's, is
  // never replaced from here.
  const savedIsSarv = !setup?.endpoint || setup.endpoint === SARV_SCANNER_ORIGIN;
  const sarvSignIn = offersSarv && method === 'sarv' && Boolean(setup) &&
    (!setup!.configured || ((savedCredentialsLocked || savedSignInRejected) && savedIsSarv));
  const sarvConnected = offersSarv && method === 'sarv' && Boolean(setup?.configured) && savedIsSarv && !sarvSignIn;

  useEffect(() => {
    activeRef.current = true;
    const previous = document.activeElement as HTMLElement | null;
    cancelRef.current?.focus();
    return () => { activeRef.current = false; previous?.focus(); };
  }, []);

  useEffect(() => () => {
    oauthGeneration.current += 1;
    if (oauthTransaction.current) void api?.cancelSarvOAuth?.().catch(() => {});
    oauthTransaction.current = false;
  }, [api]);

  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        if (!api) throw new Error('Scanner setup is unavailable');
        const [response, warningPreferences] = await Promise.all([
          api.getSetup(extensionId),
          api.getUnscannedWarningPreferences?.().catch(() => undefined),
        ]);
        if (!current) return;
        if (!response.success || !response.data) throw new Error(response.error || 'Could not load scanner setup');
        setSetup(response.data);
        setSavedCredentialsLocked(Boolean(response.data.savedCredentialsLocked));
        setSavedSignInRejected(Boolean(response.data.signInRejected));
        const sarv = extensionId === SARV_SCANNER_EXTENSION_ID && (!response.data.endpoint || response.data.endpoint === SARV_SCANNER_ORIGIN);
        setMethod(sarv ? 'sarv' : 'manual');
        setEndpoint(sarv ? SARV_SCANNER_ORIGIN : response.data.endpoint);
        setSelectedAccounts(response.data.allowedAccountIds);
        setAllowBody(response.data.allowBody);
        if (warningPreferences?.success && warningPreferences.data) {
          setSuppressedWarningAccounts(warningPreferences.data.suppressedAccountIds);
        }
      } catch (failure) {
        if (current) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (current) setBusy(null);
      }
    };
    void load();
    return () => { current = false; };
  }, [api, extensionId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }
      if (event.key === 'Tab') {
        const controls = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]'
        ) ?? []);
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [busy, onClose]);

  const invalidate = () => {
    oauthGeneration.current += 1;
    if (oauthTransaction.current) void api?.cancelSarvOAuth?.().catch(() => {});
    oauthTransaction.current = false;
    setChallenge(null);
    setOAuthAccountId(null);
    setAttachmentConsent(false);
    setBodyConsent(false);
  };

  /** Switching connection type starts over: no challenge, consent, mailbox choice or typed credential carries across. */
  const chooseMethod = (next: ScannerMethod) => {
    if (next === method || busy) return;
    invalidate(); setCredential(''); setError(''); setSelectedAccounts([]); setAllowBody(false);
    setMethod(next);
    setEndpoint(next === 'sarv' ? SARV_SCANNER_ORIGIN : setup?.endpoint && setup.endpoint !== SARV_SCANNER_ORIGIN ? setup.endpoint : '');
  };

  const connectSarv = async () => {
    if (!api?.connectSarvOAuth || busy || !sarvSignIn || selectedAccounts.length !== 1) return;
    const accountId = selectedAccounts[0]!;
    invalidate(); setCredential(''); setError(''); setBusy('connecting');
    const generation = oauthGeneration.current;
    oauthTransaction.current = true;
    try {
      const response = await api.connectSarvOAuth(accountId);
      if (!activeRef.current || generation !== oauthGeneration.current) return;
      if (!response.success || !response.data) throw new Error(response.error || 'Scanner sign-in failed. Try again.');
      if (!response.data.challenge || response.data.setup.endpoint !== SARV_SCANNER_ORIGIN ||
        !response.data.setup.accounts?.some(account => account.id === accountId)) {
        throw new Error('Scanner access does not match this mailbox. Sign in again.');
      }
      setSetup(response.data.setup); setEndpoint(response.data.setup.endpoint);
      setSelectedAccounts([accountId]); setOAuthAccountId(accountId); setAllowBody(false);
      setChallenge(response.data.challenge);
    } catch (failure) {
      if (activeRef.current && generation === oauthGeneration.current) {
        oauthTransaction.current = false;
        void api.cancelSarvOAuth?.().catch(() => {});
        setError(failure instanceof Error ? failure.message : 'Scanner sign-in failed. Try again.');
      }
    } finally {
      if (activeRef.current && generation === oauthGeneration.current) setBusy(null);
    }
  };

  /** Check a scanner. Sarv Scanner is checked with the saved sign-in only; a typed credential goes to main once and is cleared. */
  const probe = async () => {
    const target = method === 'sarv' ? SARV_SCANNER_ORIGIN : endpoint.trim();
    if (!api || busy || !target) return;
    setBusy('probing'); setError(''); invalidate();
    const secret = method === 'manual' ? credential.trim() || undefined : undefined;
    setCredential('');
    try {
      const response = await api.probe(extensionId, target, secret);
      if (!activeRef.current) return;
      if (!response.success || !response.data) throw new Error(response.error || 'Could not verify scanner');
      setSetup(response.data.setup);
      setChallenge(response.data.challenge);
      setSelectedAccounts((accounts) => accounts.filter((id) => response.data!.setup.accounts?.some((account) => account.id === id)));
    } catch (failure) {
      if (activeRef.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (activeRef.current) setBusy(null);
    }
  };

  const canSave = Boolean(challenge && selectedAccounts.length > 0 && attachmentConsent && (!allowBody || bodyConsent) && !busy &&
    (!oauthAccountId || (selectedAccounts.length === 1 && selectedAccounts[0] === oauthAccountId && !allowBody)));
  const save = async () => {
    if (!api || !canSave || !challenge) return;
    setBusy('saving'); setError('');
    try {
      const response = oauthAccountId ? await api.completeSarvOAuth({ challenge, accountId: oauthAccountId, attachmentConsent }) : await api.configure(extensionId, {
        challenge, allowedAccountIds: selectedAccounts, allowBody, attachmentConsent, bodyConsent,
      });
      if (!activeRef.current) return;
      if (!response.success) throw new Error(response.error || 'Could not enable scanning');
      if (oauthAccountId && (!response.data?.configured || !response.data.enabled || response.data.allowedAccountIds.length !== 1 || response.data.allowedAccountIds[0] !== oauthAccountId)) {
        throw new Error('Antivirus was not enabled for the selected mailbox. Sign in again.');
      }
      oauthTransaction.current = false;
      onClose();
    } catch (failure) {
      if (activeRef.current) {
        if (oauthAccountId) invalidate();
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (activeRef.current) setBusy(null);
    }
  };

  const disable = async () => {
    if (!api || busy) return;
    setBusy('disabling'); setError('');
    try {
      const response = await api.disable(extensionId);
      if (!activeRef.current) return;
      if (!response.success) throw new Error(response.error || 'Could not disable scanning');
      onClose();
    } catch (failure) {
      if (activeRef.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (activeRef.current) setBusy(null);
    }
  };

  const showWarningsAgain = async (accountId: string) => {
    if (!api || resettingWarningAccount) return;
    setResettingWarningAccount(accountId); setError('');
    try {
      const response = await api.resetUnscannedWarningPreference(accountId);
      if (!activeRef.current) return;
      if (!response.success) throw new Error('Could not restore antivirus warnings. Try again.');
      setSuppressedWarningAccounts((accounts) => accounts.filter((id) => id !== accountId));
    } catch {
      if (activeRef.current) setError('Could not restore antivirus warnings. Try again.');
    } finally {
      if (activeRef.current) setResettingWarningAccount(null);
    }
  };

  const privacyUrl = setup?.privacyPolicyUrl && /^https?:\/\//i.test(setup.privacyPolicyUrl) ? setup.privacyPolicyUrl : null;
  return (
    <div className="fixed inset-0 z-[280] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="antivirus-setup-title">
      <div ref={dialogRef} className="flex max-h-[90vh] w-full max-w-xl flex-col rounded-lg border border-border bg-card shadow-2xl">
        <header className="flex items-center justify-between border-b border-border p-4">
          <div>
            <h2 id="antivirus-setup-title" className="font-semibold">Set up antivirus scanning</h2>
            <p className="mt-1 text-xs text-muted-foreground">Scanner access for {extensionId}</p>
          </div>
          <button ref={cancelRef} type="button" disabled={busy === 'saving' || busy === 'disabling'} onClick={onClose} className="rounded px-2 py-1 text-sm hover:bg-muted" aria-label="Close scanner setup">Close</button>
        </header>
        <div className="space-y-4 overflow-y-auto p-4 text-sm">
          {savedCredentialsLocked && <p role="status" aria-label="Saved scanner sign-in" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 leading-relaxed text-amber-900 dark:text-amber-100">Saved scanner sign-in is locked. Sign in again for this session, or unlock the system keychain. Your saved scanner settings will be kept.</p>}
          {!savedCredentialsLocked && savedSignInRejected && <p role="status" aria-label="Saved scanner sign-in" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 leading-relaxed text-amber-900 dark:text-amber-100">The scanner no longer accepts the saved sign-in, so attachments cannot be scanned. Sign in again, or enter a new credential and verify the scanner.</p>}
          {sessionOnly && <section role="status" aria-label="Scanner credential storage" className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-amber-900 dark:text-amber-100">
            <h3 className="font-semibold">Scanner sign-in lasts for this session</h3>
            <p className="leading-relaxed">Without system-keychain storage, your scanner credential stays only in app memory and is never saved to disk. Sign in again after quitting Inbox.</p>
            <p className="leading-relaxed">Once the keychain is available, verify the scanner and enable scanning again to save it securely.</p>
          </section>}
          <p className="text-muted-foreground">When you view, open or download an attachment from an approved account, the app fetches it in the background and sends it to this scanner. You can view, open or save it only after a complete scan reports no threat. Manual scans remain available. Review the operator and privacy terms before enabling sharing.</p>
          <p className="text-muted-foreground">If scanning has not been set up for an account, you can choose to continue without scanning after a warning. The attachment will be marked as not scanned.</p>
          <p className="text-xs text-muted-foreground">This applies to every mail provider in the accounts you approve below. Attachment viewing, opening and downloads do not send the email body.</p>
          <p className="text-xs text-muted-foreground">Temporary processing; cancellation requests do not prove deletion and active inspection may continue until the scanner worker finishes.</p>
          {setup?.accounts?.some((account) => suppressedWarningAccounts.includes(account.id)) && (
            <section aria-label="Missing-setup warnings" className="space-y-2 rounded border border-border bg-muted/30 p-3">
              <h3 className="font-medium">Missing-setup warnings</h3>
              <p className="text-xs text-muted-foreground">You chose to hide the warning before viewing, opening or downloading unscanned attachments from these accounts.</p>
              {setup.accounts.filter((account) => suppressedWarningAccounts.includes(account.id)).map((account) => (
                <div key={account.id} className="flex items-center justify-between gap-3">
                  <span className="min-w-0 break-all">{account.name || account.email}</span>
                  <button type="button" disabled={Boolean(busy) || Boolean(resettingWarningAccount)} aria-label={`Show antivirus warnings again for ${account.email}`} onClick={() => { void showWarningsAgain(account.id); }} className="shrink-0 text-xs text-primary underline underline-offset-2 disabled:opacity-50">{resettingWarningAccount === account.id ? 'Restoring…' : 'Show warnings again'}</button>
                </div>
              ))}
            </section>
          )}
          {offersSarv && <fieldset disabled={Boolean(busy)} className="space-y-2">
            <legend className="mb-2 font-medium">How to connect a scanner</legend>
            <label className="flex items-start gap-2 rounded border border-border p-3">
              <input type="radio" name="scanner-method" aria-label="Connect Sarv Scanner" checked={method === 'sarv'} onChange={() => chooseMethod('sarv')} className="mt-1" />
              <span><span className="font-medium">Connect Sarv Scanner</span>
                <span className="block text-xs text-muted-foreground">Sign in with Sarv in your browser to use {SARV_SCANNER_ORIGIN}. There is no address or credential to type.</span></span>
            </label>
            <label className="flex items-start gap-2 rounded border border-border p-3">
              <input type="radio" name="scanner-method" aria-label="Add a scanner manually" checked={method === 'manual'} onChange={() => chooseMethod('manual')} className="mt-1" />
              <span><span className="font-medium">Add a scanner manually</span>
                <span className="block text-xs text-muted-foreground">Enter your own scanner&apos;s address and, if it needs one, its credential.</span></span>
            </label>
          </fieldset>}
          {method === 'sarv' && <section aria-label="Sarv Scanner sign-in" className="space-y-2 rounded border border-border p-3">
            <p className="text-xs text-muted-foreground">Scanner address: <span className="break-all">{SARV_SCANNER_ORIGIN}</span></p>
            {sarvSignIn && <>
              <p className="text-muted-foreground">{savedCredentialsLocked
                ? 'Choose exactly one mailbox below, then sign in again and review scanner sharing. Your locked saved sign-in will be kept.'
                : savedSignInRejected
                  ? 'Choose exactly one mailbox below, then sign in again and review scanner sharing. The new sign-in replaces the one the scanner refused.'
                  : 'Choose exactly one mailbox below, then connect. Sarv opens in your browser to sign in; Inbox keeps the sign-in and never gives it to the extension. You review the scanner\'s privacy terms before anything is shared.'}</p>
              <button type="button" disabled={Boolean(busy) || Boolean(oauthAccountId) || selectedAccounts.length !== 1 || !api?.connectSarvOAuth} onClick={() => { void connectSarv(); }} className="rounded border border-border px-3 py-2 hover:bg-muted disabled:opacity-50">{busy === 'connecting' ? 'Waiting for browser sign-in…' : savedCredentialsLocked ? 'Sign in with Sarv for this session' : savedSignInRejected ? 'Sign in with Sarv again' : 'Connect Sarv Scanner'}</button>
              {busy === 'connecting' && <button type="button" onClick={() => { invalidate(); setBusy(null); }} className="ml-2 text-primary underline underline-offset-2">Cancel sign-in</button>}
              {oauthAccountId && <><p className="text-muted-foreground">This sign-in is limited to {setup?.accounts?.find(account => account.id === oauthAccountId)?.email || 'the selected mailbox'}. Email body scanning stays off.</p><button type="button" disabled={Boolean(busy)} onClick={() => { invalidate(); }} className="text-primary underline underline-offset-2">Change mailbox</button></>}
            </>}
            {sarvConnected && <>
              <p className="text-muted-foreground">Sarv Scanner is connected. To change which mailboxes share attachments, or email body scanning, check it again with the saved sign-in.</p>
              <button type="button" disabled={Boolean(busy)} onClick={() => { void probe(); }} className="rounded border border-border px-3 py-2 hover:bg-muted disabled:opacity-50">{busy === 'probing' ? 'Verifying…' : 'Verify Sarv Scanner'}</button>
            </>}
            {!sarvSignIn && !sarvConnected && setup && <p className="text-muted-foreground">Another scanner is set up. To use Sarv Scanner instead, turn scanning off first.</p>}
          </section>}
          {method === 'manual' && <>
            <label className="block">Scanner endpoint
              <input aria-label="Scanner endpoint" type="url" value={endpoint} disabled={Boolean(busy)} placeholder="https://scanner.example" onChange={(event) => {
                setEndpoint(event.target.value); invalidate(); setSelectedAccounts([]); setAllowBody(false);
              }} className="mt-1 w-full rounded border border-border bg-background px-3 py-2" />
            </label>
            <label className="block">Authentication credential (optional)
              <input aria-label="Authentication credential" type="password" autoComplete="off" value={credential} disabled={Boolean(busy)} onChange={(event) => { setCredential(event.target.value); invalidate(); }} className="mt-1 w-full rounded border border-border bg-background px-3 py-2" />
              <span className="mt-1 block text-xs text-muted-foreground">{sessionOnly ? 'Kept only in app memory for this session and never returned to the extension.' : 'Stored by the app in its credential store and never returned to the extension.'} Leave blank to retain an existing credential for this endpoint.</span>
            </label>
            <button type="button" disabled={Boolean(busy) || !endpoint.trim()} onClick={() => { void probe(); }} className="rounded border border-border px-3 py-2 hover:bg-muted disabled:opacity-50">{busy === 'probing' ? 'Verifying…' : 'Verify scanner'}</button>
          </>}
          {setup && (challenge || setup.configured) && (
            <section aria-label="Scanner privacy details" className="space-y-2 rounded border border-border bg-muted/30 p-3">
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                <dt>Operator</dt><dd>{setup.operator || 'Not disclosed'}</dd>
                <dt>Region</dt><dd>{setup.region || 'Not disclosed'}</dd>
                <dt>Metadata retention</dt><dd>{setup.metadataRetentionSeconds === undefined ? 'Not disclosed' : `${setup.metadataRetentionSeconds} seconds`}</dd>
                {setup.contentLifetimeSeconds !== undefined && <><dt>Content processing lifetime</dt><dd>Up to {setup.contentLifetimeSeconds} seconds</dd></>}
                {setup.resultLifetimeSeconds !== undefined && <><dt>Result lifetime</dt><dd>Up to {setup.resultLifetimeSeconds} seconds</dd></>}
                <dt>Privacy terms version</dt><dd className="break-all">{setup.privacyTermsVersion || 'Not disclosed'}</dd>
                <dt>Scan policy version</dt><dd className="break-all">{setup.scanPolicyVersion || 'Not disclosed'}</dd>
              </dl>
              {privacyUrl && <button type="button" className="text-primary underline" onClick={() => { void window.electronAPI.app.openExternal(privacyUrl); }}>Read privacy policy</button>}
              {setup.developmentOnly && <p className="text-amber-600">This localhost service uses an unencrypted development connection.</p>}
            </section>
          )}
          <fieldset disabled={Boolean(busy) || Boolean(oauthAccountId)} className="space-y-2">
            <legend className="mb-2 font-medium">Accounts allowed to share selected attachments</legend>
            {(setup?.accounts ?? []).map((account) => <label key={account.id} className="flex items-start gap-2">
              <input type="checkbox" checked={selectedAccounts.includes(account.id)} onChange={(event) => {
                setSelectedAccounts((ids) => event.target.checked ? [...ids, account.id] : ids.filter((id) => id !== account.id));
                setAttachmentConsent(false); setBodyConsent(false);
              }} />
              <span>{account.name || account.email} <span className="text-muted-foreground">{account.name ? `(${account.email})` : ''}</span></span>
            </label>)}
            {!setup?.accounts?.length && <p className="text-muted-foreground">Add a mail account before enabling scanner sharing.</p>}
          </fieldset>
          <label className="flex items-start gap-2"><input type="checkbox" checked={attachmentConsent} disabled={!challenge || Boolean(busy)} onChange={(event) => setAttachmentConsent(event.target.checked)} /><span>I agree to send selected attachments, including each attachment I view, open or download from these accounts, to {setup?.operator || 'this scanner'} under the privacy terms shown above.</span></label>
          <label className="flex items-start gap-2"><input type="checkbox" checked={allowBody} disabled={Boolean(busy) || Boolean(oauthAccountId)} onChange={(event) => { setAllowBody(event.target.checked); setBodyConsent(false); }} /><span>Allow email body scanning when I choose it for a message</span></label>
          {allowBody && <label className="flex items-start gap-2"><input type="checkbox" checked={bodyConsent} disabled={!challenge || Boolean(busy)} onChange={(event) => setBodyConsent(event.target.checked)} /><span>I separately agree to share email body text with this scanner. Each body scan still requires my explicit choice.</span></label>}
          {error && <p role="alert" className="rounded border border-destructive/40 bg-destructive/10 p-3 text-destructive">{error}</p>}
        </div>
        <footer className="flex items-center justify-between gap-2 border-t border-border p-4">
          <button type="button" disabled={Boolean(busy) || !setup?.enabled} onClick={() => { void disable(); }} className="rounded border border-border px-3 py-2 text-sm disabled:opacity-50">{busy === 'disabling' ? 'Disabling…' : 'Disable scanning'}</button>
          <div className="flex gap-2">
            <button type="button" disabled={busy === 'saving' || busy === 'disabling'} onClick={onClose} className="rounded border border-border px-3 py-2 text-sm">Cancel</button>
            <button type="button" disabled={!canSave} onClick={() => { void save(); }} className="rounded bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50">{busy === 'saving' ? 'Enabling…' : 'Enable scanning'}</button>
          </div>
        </footer>
      </div>
    </div>
  );
}
