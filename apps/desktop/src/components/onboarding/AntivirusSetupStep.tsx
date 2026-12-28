import type { AntivirusSetupStatus } from '@sarvinbox/core';
import { ArrowLeft, ArrowRight, CheckCircle2, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ScannerPrivacyTerms } from '../antivirus/ScannerPrivacyTerms';
import { useSarvScannerSignIn } from '../antivirus/useSarvScannerSignIn';

import { ProviderIcon } from './ProviderIcon';

export interface AntivirusSetupStepProps {
  stage: 'provider' | 'connection';
  active: boolean;
  accountId: string | null;
  onStageChange(stage: 'provider' | 'connection'): void;
  onBack(): void;
  onComplete(result: { enabled: boolean; providerName?: string }): void;
}

const providerName = (setup: AntivirusSetupStatus | null) => setup?.endpoint === 'https://av.sarv.com' ? 'Sarv Antivirus' : setup?.operator || 'Your scanner';

export function AntivirusSetupStep({ stage, active, accountId, onStageChange, onBack, onComplete }: AntivirusSetupStepProps) {
  const [setup, setSetup] = useState<AntivirusSetupStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const generation = useRef(0);
  const mounted = useRef(true);
  const api = window.electronAPI?.antivirus;
  const signIn = useSarvScannerSignIn(accountId, { skippable: true });
  const { challenge, consent: attachmentConsent, setConsent: setAttachmentConsent } = signIn;
  const busy = loading ? 'loading' : signIn.busy;
  const error = loadError || signIn.error;
  const protectedAccount = Boolean(accountId && setup?.configured && setup.enabled && !setup.savedCredentialsLocked && setup.allowedAccountIds.includes(accountId));
  const account = setup?.accounts?.find(value => value.id === accountId);
  const sessionOnly = setup?.credentialStorage === 'session';
  const { reset } = signIn;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current += 1; };
  }, []);

  useEffect(() => {
    const current = ++generation.current;
    reset(); setLoadError('');
    if (!active) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void (async () => {
      try {
        if (!api?.getOnboardingSetup) throw new Error('Scanner setup is unavailable in this app. Update Inbox or skip for now.');
        const response = await api.getOnboardingSetup();
        if (current !== generation.current || !mounted.current) return;
        if (!response.success || !response.data) throw new Error(response.error || 'Could not read scanner setup. Retry or skip for now.');
        setSetup(response.data);
      } catch (failure) {
        if (current === generation.current && mounted.current) setLoadError(failure instanceof Error ? failure.message : 'Could not read scanner setup. Retry or skip for now.');
      } finally {
        if (current === generation.current && mounted.current) setLoading(false);
      }
    })();
    return () => { generation.current += 1; reset(); };
  }, [active, accountId, api, reset]);

  const result = () => ({ enabled: protectedAccount, ...(protectedAccount ? { providerName: providerName(setup) } : {}) });
  const leave = async (back = false) => {
    if (busy === 'saving') return;
    generation.current += 1;
    setLoading(false); setLoadError(''); reset();
    await api?.cancelSarvOAuth?.().catch(() => {});
    if (!mounted.current) return;
    if (back) { if (stage === 'connection') onStageChange('provider'); else onBack(); }
    else onComplete(result());
  };

  const connect = async () => {
    if (setup?.configured && !setup.savedCredentialsLocked) return;
    setLoadError('');
    const probed = await signIn.connect();
    if (probed && mounted.current) setSetup(probed);
  };

  const enable = async () => {
    const saved = await signIn.enable();
    if (!saved || !mounted.current) return;
    setSetup(saved);
    onComplete({ enabled: true, providerName: 'Sarv Antivirus' });
  };

  const warning = <p className="text-sm leading-relaxed text-muted-foreground">If you skip setup, Inbox warns before viewing or downloading unscanned attachments. Scanner errors and detected threats remain blocked when scanning is connected.</p>;
  return (
    <div className="space-y-6" aria-busy={Boolean(busy)}>
      <header>
        <p className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">Antivirus · optional</p>
        <h2 className="text-2xl font-semibold tracking-tight">{stage === 'provider' ? 'Protect your attachments.' : 'Connect Sarv Antivirus'}</h2>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{stage === 'provider' ? 'Add virus scanning before opening or downloading email attachments.' : 'Approve scanner access with Sarv, then review its privacy terms.'}</p>
      </header>
      {setup?.savedCredentialsLocked && <p role="status" aria-label="Saved scanner sign-in" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm leading-relaxed text-amber-900 dark:text-amber-100">Saved scanner sign-in is locked. Sign in again for this session, or unlock the system keychain. Your saved scanner settings will be kept.</p>}
      {sessionOnly && <section role="status" aria-label="Scanner credential storage" className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-900 dark:text-amber-100">
        <h3 className="font-semibold">Scanner sign-in lasts for this session</h3>
        <p className="leading-relaxed">Without system-keychain storage, your scanner credential stays only in app memory and is never saved to disk. Sign in again after quitting Inbox.</p>
        <p className="leading-relaxed">Once the keychain is available, verify the scanner and enable scanning again in scanner settings to save it securely.</p>
      </section>}
      {stage === 'provider' ? (
        <>
          <button type="button" disabled={Boolean(busy)} onClick={() => onStageChange('connection')} className="flex w-full items-center gap-4 rounded-xl border border-border bg-background p-5 text-left transition-colors hover:border-primary hover:bg-primary/5 disabled:opacity-50">
            <ProviderIcon id="sarv" />
            <span className="min-w-0 flex-1"><span className="block font-medium">Sarv Antivirus</span><span className="mt-1 block text-sm text-muted-foreground">av.sarv.com · Connect securely with OAuth</span></span>
            <ArrowRight aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
          </button>
          <p className="text-sm text-muted-foreground">Files are sent to https://av.sarv.com for scanning when you view or download them.</p>
          {protectedAccount && <p className="flex items-center gap-2 text-sm text-primary"><CheckCircle2 aria-hidden="true" className="h-4 w-4" />{providerName(setup)} is already connected for this mailbox.</p>}
        </>
      ) : (
        <>
          <section className="space-y-4 rounded-xl border border-border bg-muted/20 p-5">
            <div className="flex items-center gap-3"><ProviderIcon id="sarv" /><div><h3 className="font-medium">Sarv Antivirus</h3><p className="text-sm text-muted-foreground">https://av.sarv.com</p></div></div>
            {protectedAccount ? <p className="flex items-center gap-2 text-sm text-primary"><CheckCircle2 aria-hidden="true" className="h-4 w-4" />{providerName(setup)} is already protecting this mailbox.</p> : setup?.configured && !setup.savedCredentialsLocked ? (
              <p className="text-sm text-muted-foreground">Your existing scanner connection is kept. Review its approved accounts in Security → Antivirus after onboarding to add this mailbox.</p>
            ) : challenge ? (
              <>
                <ScannerPrivacyTerms setup={setup} mailbox={account?.email || accountId || ''} />
                <label className="flex items-start gap-3 text-sm leading-relaxed"><input type="checkbox" checked={attachmentConsent} disabled={Boolean(busy)} onChange={event => setAttachmentConsent(event.target.checked)} className="mt-1 shrink-0" /><span>I agree to send attachments I view, open or download from {account?.email || 'this mailbox'} to {setup?.operator} under these privacy terms. Email body scanning stays off.</span></label>
                <button type="button" disabled={!attachmentConsent || Boolean(busy)} onClick={() => { void enable(); }} className="flex items-center justify-center gap-2 rounded-lg bg-primary px-5 py-3 text-sm font-medium text-primary-foreground disabled:opacity-50">{busy === 'saving' ? <><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />Enabling antivirus…</> : 'Enable antivirus'}</button>
              </>
            ) : (
              <>
                <p className="text-sm leading-relaxed text-muted-foreground">Sign in with Sarv in your browser. An existing Sarv session can reuse your sign-in; scanner access is approved separately from email and AI.</p>
                <p className="text-sm leading-relaxed text-muted-foreground">After you review the scanner’s privacy terms, Inbox creates a scanning credential valid for 90 days. {sessionOnly ? 'It stays only in app memory for this session. Sign in again after quitting Inbox.' : 'When the system keychain is available, Inbox saves it securely on this device. Reconnect when it expires.'}</p>
                <button type="button" disabled={Boolean(busy) || !accountId || !api?.connectSarvOAuth} onClick={() => { void connect(); }} className="flex items-center justify-center gap-2 rounded-lg bg-primary px-5 py-3 text-sm font-medium text-primary-foreground disabled:opacity-50">{busy === 'connecting' ? <><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />Waiting for browser sign-in…</> : error ? 'Retry Sarv sign-in' : 'Connect with Sarv'}</button>
                {busy === 'connecting' && <button type="button" onClick={signIn.cancel} className="text-sm text-primary underline underline-offset-2">Cancel sign-in</button>}
                {!accountId && <p className="text-sm text-muted-foreground">Connect an email account before enabling scanner sharing.</p>}
              </>
            )}
          </section>
          {warning}
        </>
      )}
      {busy === 'loading' && <p role="status" className="text-sm text-muted-foreground">Checking existing scanner setup…</p>}
      {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-5">
        <button type="button" disabled={busy === 'saving'} onClick={() => { void leave(true); }} className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50"><ArrowLeft aria-hidden="true" className="h-4 w-4" />Back</button>
        <button type="button" disabled={busy === 'saving'} onClick={() => { void leave(); }} className={protectedAccount ? 'rounded-lg bg-primary px-5 py-3 text-sm font-medium text-primary-foreground' : 'text-sm text-primary hover:underline disabled:opacity-50'}>{protectedAccount ? 'Continue' : 'Skip for now'}</button>
      </footer>
    </div>
  );
}
