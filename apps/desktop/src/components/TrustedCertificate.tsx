import { ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';

import { formatFingerprint } from '../utils/certificate-review';

type Kind = 'imap' | 'smtp';

interface ApprovedCertificate {
  host: string;
  port: number;
  sha256: string;
  approvedAt: number;
  validTo: string;
}

interface TrustedCertificateProps {
  /** The account whose approved certificate to show. */
  accountId: string | null | undefined;
  kind: Kind;
  /** The server the account uses now; a certificate approved for another host or port is not shown. */
  host?: string;
  port?: number;
}

/** Lower-cased, trimmed, one trailing root dot removed — main's own host rule. */
const normalizeHost = (host: string): string => {
  const h = host.trim().toLowerCase();
  return h.endsWith('.') ? h.slice(0, -1) : h;
};
const sameHost = (a: string, b: string): boolean => normalizeHost(a) === normalizeHost(b);

/**
 * The certificate the user approved for this account's server (CASA 4.1.2):
 * its SHA-256 fingerprint and when it was approved, with Remove. Shows nothing
 * when there is none — the server is then checked against the system's trusted
 * authorities like any other. Approving happens only in main's own dialog,
 * during a connect; removing one here stops trusting it at once (main closes
 * the connections that used it), and the next reconnect from the account
 * settings asks again.
 */
export function TrustedCertificate({ accountId, kind, host, port }: TrustedCertificateProps) {
  const [certificate, setCertificate] = useState<ApprovedCertificate | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removed, setRemoved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setCertificate(null);
    setRemoved(false);
    setError('');
    if (!accountId) return;
    void (async () => {
      try {
        const res = await window.electronAPI?.certificates?.list(accountId);
        if (cancelled || !res?.success) return;
        const found = res.data?.[kind];
        const matches = found && (!host || sameHost(found.host, host)) && (port === undefined || found.port === port);
        setCertificate(matches ? found : null);
      } catch {
        // Nothing to show: the server is then checked like any other.
      }
    })();
    return () => { cancelled = true; };
  }, [accountId, kind, host, port]);

  const remove = async () => {
    if (!accountId) return;
    setRemoving(true);
    setError('');
    try {
      const res = await window.electronAPI.certificates.remove(accountId, kind);
      if (!res?.success) throw new Error(res?.error || 'The approved certificate could not be removed.');
      setCertificate(null);
      setRemoved(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRemoving(false);
    }
  };

  if (removed) {
    return (
      <p className="text-xs text-muted-foreground" role="status">
        Certificate removed. Sarv Inbox will ask about this server&apos;s certificate when you reconnect the account.
      </p>
    );
  }
  if (!certificate) return null;

  const approved = new Date(certificate.approvedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  return (
    <div className="flex items-start gap-2 p-3 border border-border rounded-md bg-muted/20" data-testid={`trusted-certificate-${kind}`}>
      <ShieldCheck className="h-4 w-4 mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="flex-1 min-w-0 space-y-1">
        <div className="text-sm font-medium">Trusted certificate</div>
        <div className="text-xs text-muted-foreground">
          Only this certificate is accepted for {certificate.host}:{certificate.port}. Approved {approved}; valid until {certificate.validTo}.
        </div>
        <div className="text-xs" aria-label={`SHA-256 fingerprint ${certificate.sha256}`}>
          <span className="text-muted-foreground">SHA-256 </span>
          <code className="font-mono break-all">
            {formatFingerprint(certificate.sha256).map((group, index, groups) => (
              // The separating ':' stays with its group, so a copied fingerprint is whole.
              <span key={index} className="block">{group}{index < groups.length - 1 ? ':' : ''}</span>
            ))}
          </code>
        </div>
        {error && <div className="text-xs text-destructive">{error}</div>}
      </div>
      <button
        type="button"
        onClick={() => void remove()}
        disabled={removing}
        className="shrink-0 px-2.5 py-1 text-xs text-destructive hover:bg-destructive/10 rounded-md transition-colors disabled:opacity-50"
      >
        {removing ? 'Removing…' : 'Remove'}
      </button>
    </div>
  );
}
