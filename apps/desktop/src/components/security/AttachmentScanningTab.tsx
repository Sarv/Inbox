import type { AntivirusSetupStatus } from '@sarvinbox/core';
import { formatDistanceStrict } from 'date-fns';
import { Loader2, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  SCAN_FAILURE_DESCRIPTIONS,
  type AttachmentScannerSummary,
  type ScanFailureRecord,
  type ScannerConnectionTest,
} from '../../utils/attachment-scan-failures';
import { AntivirusSetupDialog } from '../antivirus/AntivirusSetupModal';

/**
 * Security → Attachment scanning: one card per scanner extension that is
 * turned on. It shows what the saved setup is (never its credential), checks
 * it against the scanner without changing it, opens the one setup dialog the
 * app has, and says why the last scan failed. Shown only while such an
 * extension is on (see `Security`).
 */
export function AttachmentScanningTab({ scanners, onChanged }: {
  scanners: AttachmentScannerSummary[];
  /** Ask main again: setup or the last failure may have changed. */
  onChanged: () => void;
}) {
  return (
    <div className="w-full p-6 space-y-6">
      <p className="text-sm text-muted-foreground">
        Attachments from the accounts you approve are sent to the scanner before you can view, open or save them.
        Check the scanner here, sign in again, or change which accounts it may scan.
      </p>
      {scanners.map((scanner) => (
        <ScannerCard key={scanner.extensionId} scanner={scanner} onChanged={onChanged} />
      ))}
    </div>
  );
}

const transientNote = (transient: boolean) => (transient
  ? 'This usually clears on its own. Try again in a moment.'
  : 'This needs your attention before scanning can work.');

function statusOf(setup: AntivirusSetupStatus): { label: string; tone: 'ok' | 'warn' | 'none' } {
  if (setup.savedCredentialsLocked) return { label: 'Saved sign-in is locked', tone: 'warn' };
  if (setup.signInRejected) return { label: 'The scanner refused the saved sign-in', tone: 'warn' };
  if (setup.configured) return { label: 'Set up', tone: 'ok' };
  return { label: 'Not set up', tone: 'none' };
}

function credentialLabel(setup: AntivirusSetupStatus): string {
  if (setup.savedCredentialsLocked) return 'In the system keychain, which is locked. Unlock it, or sign in again for this session.';
  if (setup.credentialStorage === 'os-keychain') return 'In the system keychain';
  if (setup.credentialStorage === 'session') return 'In memory for this session only. Sign in again after quitting Inbox.';
  return 'Unknown';
}

function TestResult({ result }: { result: ScannerConnectionTest }) {
  if (!result.ok) {
    return (
      <p data-test-result="failed" className="text-amber-700 dark:text-amber-400">
        {SCAN_FAILURE_DESCRIPTIONS[result.reason]} {transientNote(result.transient)}
      </p>
    );
  }
  const updated = Date.parse(result.engine.signaturesUpdatedAt);
  const age = Number.isFinite(updated) ? formatDistanceStrict(updated, result.checkedAt, { addSuffix: true }) : null;
  return (
    <p data-test-result="ok" className="text-green-700 dark:text-green-400">
      Connected. {result.engine.name} {result.engine.version}, virus definitions {result.engine.signatureVersion}
      {age ? ` updated ${age}` : ''}.
    </p>
  );
}

function LastFailure({ failure }: { failure: ScanFailureRecord | null }) {
  if (!failure) return <p className="text-muted-foreground">No failed scans since Inbox started.</p>;
  return (
    <p data-last-failure={failure.reason}>
      <span className="font-medium">Last failed scan, {new Date(failure.at).toLocaleString()}:</span>{' '}
      {SCAN_FAILURE_DESCRIPTIONS[failure.reason]}{' '}
      <span className="text-muted-foreground">{transientNote(failure.transient)}</span>
    </p>
  );
}

function ScannerCard({ scanner, onChanged }: { scanner: AttachmentScannerSummary; onChanged: () => void }) {
  const [setup, setSetup] = useState<AntivirusSetupStatus | null>(null);
  const [loadError, setLoadError] = useState('');
  const [test, setTest] = useState<ScannerConnectionTest | null>(null);
  const [testError, setTestError] = useState('');
  const [testing, setTesting] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const mounted = useRef(true);
  const usable = scanner.available && scanner.granted;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback(async () => {
    if (!usable) return;
    try {
      const response = await window.electronAPI.antivirus.getSetup(scanner.extensionId);
      if (!mounted.current) return;
      if (!response.success || !response.data) throw new Error('unavailable');
      setSetup(response.data);
      setLoadError('');
    } catch {
      if (mounted.current) setLoadError('Scanner setup could not be read. Try again.');
    }
  }, [scanner.extensionId, usable]);

  useEffect(() => { void load(); }, [load]);

  const runTest = async () => {
    if (testing) return;
    setTesting(true); setTestError(''); setTest(null);
    try {
      const response = await window.electronAPI.antivirus.testConnection(scanner.extensionId);
      if (!mounted.current) return;
      if (!response.success || !response.data) throw new Error('unavailable');
      setTest(response.data);
      // A refused sign-in changes what setup offers (Sarv sign-in again).
      void load();
    } catch {
      if (mounted.current) setTestError('The connection test could not run. Try again.');
    } finally {
      if (mounted.current) setTesting(false);
    }
  };

  const closeSetup = () => {
    setSetupOpen(false);
    setTest(null);
    void load();
    onChanged();
  };

  const status = setup ? statusOf(setup) : null;
  const StatusIcon = status?.tone === 'ok' ? ShieldCheck : status?.tone === 'warn' ? ShieldAlert : ShieldQuestion;
  const approved = setup ? (setup.accounts ?? []).filter((account) => setup.allowedAccountIds.includes(account.id)) : [];

  return (
    <section aria-label={scanner.name} data-scanner={scanner.extensionId} className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm">
      <h2 className="font-semibold">{scanner.name}</h2>
      {!usable ? (
        <p role="status" className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3">
          {scanner.granted
            ? 'This extension is turned on but could not be loaded, so attachments cannot be scanned. Reinstall it, or turn it off in Settings → Extensions.'
            : 'This extension is turned on but does not have permission to scan attachments. Review it in Settings → Extensions.'}
        </p>
      ) : !setup ? (
        <p className="text-muted-foreground">{loadError || 'Loading scanner setup…'}</p>
      ) : (
        <>
          <dl className="divide-y divide-border rounded-md border border-border">
            <div className="flex flex-wrap justify-between gap-x-6 gap-y-1 px-3 py-2">
              <dt>Status</dt>
              <dd className={`flex items-center gap-1.5 ${status?.tone === 'warn' ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}`}>
                <StatusIcon aria-hidden="true" className="h-3.5 w-3.5" />{status?.label}
              </dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-6 gap-y-1 px-3 py-2">
              <dt>Scanner address</dt>
              <dd className="break-all text-muted-foreground">{setup.endpoint || 'None'}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-6 gap-y-1 px-3 py-2">
              <dt>Accounts it may scan</dt>
              <dd className="text-muted-foreground">
                {approved.length ? approved.map((account) => account.name || account.email).join(', ') : 'None approved yet'}
              </dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-6 gap-y-1 px-3 py-2">
              <dt>Sign-in kept</dt>
              <dd className={setup.savedCredentialsLocked ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}>
                {setup.configured || setup.savedCredentialsLocked ? credentialLabel(setup) : 'Nothing saved'}
              </dd>
            </div>
          </dl>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={testing || !setup.configured}
              onClick={() => { void runTest(); }}
              className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-accent disabled:opacity-50"
            >
              {testing && <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />}
              {testing ? 'Testing…' : 'Test connection'}
            </button>
            <button
              type="button"
              onClick={() => setSetupOpen(true)}
              className="rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-accent"
            >
              {setup.configured ? 'Sign in again or change setup' : 'Set up scanning'}
            </button>
          </div>
          <div role="status" aria-label="Connection test result">
            {test && <TestResult result={test} />}
            {testError && <p className="text-destructive">{testError}</p>}
          </div>
        </>
      )}
      <LastFailure failure={scanner.lastFailure} />
      {setupOpen && <AntivirusSetupDialog extensionId={scanner.extensionId} onClose={closeSetup} />}
    </section>
  );
}
