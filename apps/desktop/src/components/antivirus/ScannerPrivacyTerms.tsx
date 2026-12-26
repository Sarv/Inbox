import type { AntivirusSetupStatus } from '@sarvinbox/core';
import { ShieldCheck } from 'lucide-react';

/**
 * What the scanner says it does with a file, shown before the user agrees to
 * send one: operator, region, how long content, results and usage metadata are
 * kept, and its privacy terms. The same box in onboarding and Security →
 * Antivirus, so consent is always given against the same facts.
 */
export function ScannerPrivacyTerms({ setup, mailbox }: { setup: AntivirusSetupStatus | null; mailbox: string }) {
  const policy = setup?.privacyPolicyUrl && /^https:\/\//i.test(setup.privacyPolicyUrl) ? setup.privacyPolicyUrl : null;
  return (
    <div className="space-y-2 text-sm" aria-label="Scanner privacy details">
      <p className="flex items-center gap-2 font-medium"><ShieldCheck aria-hidden="true" className="h-4 w-4 text-primary" />Scanner access verified</p>
      <p>Mailbox: <span className="break-all font-medium">{mailbox}</span></p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-muted-foreground">
        <dt>Operator</dt><dd className="break-words">{setup?.operator}</dd>
        <dt>Region</dt><dd className="break-words">{setup?.region}</dd>
        <dt>Content lifetime</dt><dd>Up to {setup?.contentLifetimeSeconds} seconds in temporary memory</dd>
        <dt>Result lifetime</dt><dd>Up to {setup?.resultLifetimeSeconds} seconds</dd>
        <dt>Usage metadata</dt><dd>{setup?.metadataRetentionSeconds === undefined ? 'Not disclosed' : `Up to ${setup.metadataRetentionSeconds} seconds`}</dd>
        <dt>Privacy terms</dt><dd className="break-all">{setup?.privacyTermsVersion}</dd>
      </dl>
      {policy && <button type="button" onClick={() => { void window.electronAPI.app.openExternal(policy); }} className="text-primary underline underline-offset-2">Read scanner privacy policy</button>}
    </div>
  );
}
