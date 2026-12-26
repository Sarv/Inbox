import type { AntivirusSetupStatus } from '@sarvinbox/core';
import { formatDistanceStrict } from 'date-fns';
import { Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import {
  SCAN_FAILURE_DESCRIPTIONS,
  type ScanFailureRecord,
  type ScannerConnectionTest,
} from '../../utils/attachment-scan-failures';
import { dateAndTime } from '../../utils/clock';

const transientNote = (transient: boolean) => (transient
  ? 'This usually clears on its own. Try again in a moment.'
  : 'This needs your attention before scanning can work.');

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
      <span className="font-medium">Last failed scan, {dateAndTime(failure.at)}:</span>{' '}
      {SCAN_FAILURE_DESCRIPTIONS[failure.reason]}{' '}
      <span className="text-muted-foreground">{transientNote(failure.transient)}</span>
    </p>
  );
}

/**
 * The health of a scanner that is set up, inside Security → Antivirus: its
 * address, where the sign-in is kept (never the credential), a check against
 * the scanner that changes nothing, and why the last scan failed.
 */
export function ScannerHealth({ extensionId, setup, lastFailure, onChecked }: {
  extensionId: string;
  setup: AntivirusSetupStatus;
  lastFailure: ScanFailureRecord | null;
  /** Read setup again: a refused sign-in changes what the tab offers. */
  onChecked(): Promise<void>;
}) {
  const [test, setTest] = useState<ScannerConnectionTest | null>(null);
  const [testError, setTestError] = useState('');
  const [testing, setTesting] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const runTest = async () => {
    if (testing) return;
    setTesting(true); setTestError(''); setTest(null);
    try {
      const response = await window.electronAPI.antivirus.testConnection(extensionId);
      if (!mounted.current) return;
      if (!response.success || !response.data) throw new Error('unavailable');
      setTest(response.data);
      void onChecked();
    } catch {
      if (mounted.current) setTestError('The connection test could not run. Try again.');
    } finally {
      if (mounted.current) setTesting(false);
    }
  };

  return (
    <section aria-label="Scanner connection" className="space-y-3 rounded-xl border border-border p-5 text-sm">
      <h3 className="font-medium">Connection</h3>
      <dl className="divide-y divide-border rounded-md border border-border">
        <div className="flex flex-wrap justify-between gap-x-6 gap-y-1 px-3 py-2">
          <dt>Scanner address</dt>
          <dd className="break-all text-muted-foreground">{setup.endpoint || 'Unknown'}</dd>
        </div>
        <div className="flex flex-wrap justify-between gap-x-6 gap-y-1 px-3 py-2">
          <dt>Sign-in kept</dt>
          <dd className={setup.savedCredentialsLocked ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}>{credentialLabel(setup)}</dd>
        </div>
      </dl>
      <button
        type="button"
        disabled={testing || !setup.configured}
        onClick={() => { void runTest(); }}
        className="flex items-center gap-1.5 rounded-md border border-border px-3 py-2 text-sm hover:bg-muted disabled:opacity-50"
      >
        {testing && <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />}
        {testing ? 'Testing…' : 'Test connection'}
      </button>
      <div role="status" aria-label="Connection test result">
        {test && <TestResult result={test} />}
        {testError && <p className="text-destructive">{testError}</p>}
      </div>
      <LastFailure failure={lastFailure} />
    </section>
  );
}
