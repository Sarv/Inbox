import { Code, Download, Loader2, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';

import { useEscapeToClose } from '../../hooks/useEscapeToClose';
import { useEmailStore } from '../../store/email-store';
import { trapDialogTab } from '../../utils/modal-focus';
import { messageAccountOf, paneAccountOf } from '../../utils/pane-account';
import { saveMessage } from '../../utils/save-message';
import { CopyButton } from '../CopyButton';
import { IconButton } from '../Tooltip';

interface ShowOriginalModalProps {
  email: any;
  onClose: () => void;
}

/**
 * Unfold an RFC822 header block into a name -> values[] map. Continuation
 * lines (starting with whitespace) are joined onto the previous header, and a
 * header that appears multiple times (Received, Authentication-Results) keeps
 * every occurrence. Only the header block (up to the first blank line) is read.
 */
function parseRawHeaders(raw: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (!raw) return map;
  const headerBlock = raw.split(/\r?\n\r?\n/)[0] || '';
  const unfolded: string[] = [];
  for (const line of headerBlock.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && unfolded.length) {
      unfolded[unfolded.length - 1] += ' ' + line.trim();
    } else {
      unfolded.push(line);
    }
  }
  for (const line of unfolded) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    if (!name) continue;
    const value = line.slice(idx + 1).trim();
    const arr = map.get(name) || [];
    arr.push(value);
    map.set(name, arr);
  }
  return map;
}

// A `Received:` value ends with `; <date>`. Pull that trailing timestamp out.
function receivedDate(value: string): Date | null {
  const i = value.lastIndexOf(';');
  if (i === -1) return null;
  const d = new Date(value.slice(i + 1).trim());
  return Number.isNaN(d.getTime()) ? null : d;
}

export function ShowOriginalModal({ email, onClose }: ShowOriginalModalProps) {
  useEscapeToClose(true, onClose);
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  // The keys go to the window while it is up, and back to where they were. The
  // menu it is opened from is gone by then: then they go to the mail, to scroll it.
  useEffect(() => {
    const opener = document.activeElement;
    dialog.current?.focus({ preventScroll: true });
    return () => {
      const back = opener?.isConnected && opener !== document.body ? opener : document.querySelector('[data-email-detail-scroll]');
      if (back instanceof HTMLElement) back.focus({ preventScroll: true });
    };
  }, []);
  // The app does not store the source of a message, only its readable body, so
  // it is asked for here: from the account the message belongs to, once, and
  // kept in the store. When it cannot be had, that is what the window says. It
  // used to show a "reconstruction" from the stored fields instead, which
  // looks like evidence of what was sent and is not.
  const accountId = useEmailStore(s => messageAccountOf(email, paneAccountOf(s))) ?? undefined;
  const rawSource = useEmailStore(s => s.rawSourceCache[email.id]) ?? null;
  const isInflight = useEmailStore(s => s.rawSourceLoading.has(email.id));
  const prefetchRawSource = useEmailStore(s => s.prefetchRawSource);

  // Which try has been answered, and what it said. A new message or a click on
  // "Try again" is a new try.
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<{ emailId: string; attempt: number; error?: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const cached = rawSource !== null;

  useEffect(() => {
    if (cached) return;
    let current = true;
    void Promise.resolve(prefetchRawSource(email.id, accountId)).then((error) => {
      if (current) setAnswer({ emailId: email.id, attempt, error: error ?? undefined });
    });
    return () => { current = false; };
  }, [email.id, accountId, attempt, cached, prefetchRawSource]);

  const settled = answer && answer.emailId === email.id && answer.attempt === attempt ? answer : null;
  const loading = !cached && (isInflight || !settled);
  const failure = !cached && !loading ? (settled?.error || 'Could not load the original message.') : null;

  // Derived Gmail-style header summary parsed from the fetched source.
  const summary = useMemo(() => {
    const headers = parseRawHeaders(rawSource || '');
    const first = (n: string) => headers.get(n)?.[0];
    const auth = (headers.get('authentication-results') || []).join(' ; ');
    const receivedSpf = first('received-spf') || '';
    const authAndSpf = `${auth} ${receivedSpf}`;

    const spfResult = (/spf=(\w+)/i.exec(auth) || /^\s*(\w+)/.exec(receivedSpf))?.[1];
    const spfIp = (/client-ip=([0-9a-fA-F:.]+)/i.exec(authAndSpf)
      || /designates\s+([0-9a-fA-F:.]+)/i.exec(receivedSpf))?.[1];
    const dkimResult = /dkim=(\w+)/i.exec(auth)?.[1];
    const dkimDomain = /dkim=[^;]*?header\.(?:d|i)=@?([^\s;]+)/i.exec(auth)?.[1];
    const dmarcResult = /dmarc=(\w+)/i.exec(auth)?.[1];

    // Created-at + "delivered after N seconds" (Date header → final hop).
    const dateHeader = first('date');
    const sentDate = dateHeader ? new Date(dateHeader) : (email.date ? new Date(email.date * 1000) : null);
    const received = headers.get('received') || [];
    const deliveredDate = received.length ? receivedDate(received[0]) : null;
    let deliveredAfter: number | null = null;
    if (sentDate && !Number.isNaN(sentDate.getTime()) && deliveredDate) {
      const secs = Math.round((deliveredDate.getTime() - sentDate.getTime()) / 1000);
      if (secs >= 0 && secs < 60 * 60 * 24 * 7) deliveredAfter = secs;
    }

    return {
      messageId: first('message-id') || email.messageId || email.id,
      createdAt: sentDate && !Number.isNaN(sentDate.getTime()) ? sentDate.toUTCString() : null,
      deliveredAfter,
      spf: spfResult ? { result: spfResult.toUpperCase(), detail: spfIp ? `with IP ${spfIp}` : '' } : null,
      dkim: dkimResult ? { result: dkimResult.toUpperCase(), detail: dkimDomain ? `with domain ${dkimDomain}` : '' } : null,
      dmarc: dmarcResult ? { result: dmarcResult.toUpperCase(), detail: '' } : null,
    };
  }, [rawSource, email]);

  // Color the auth result: pass = green, hard failures = red, everything else
  // (none / neutral / softfail / temperror) = amber.
  const authColor = (result: string): string => {
    const k = result.toLowerCase();
    if (k === 'pass') return 'text-green-600 dark:text-green-400';
    if (k === 'fail' || k === 'permerror') return 'text-red-600 dark:text-red-400';
    return 'text-amber-600 dark:text-amber-400';
  };
  const authValue = (auth: { result: string; detail: string } | null) =>
    auth ? (
      <span>
        <span className={`font-semibold ${authColor(auth.result)}`}>{auth.result}</span>
        {auth.detail ? ` ${auth.detail}` : ''}
      </span>
    ) : null;

  const fromLabel = email.fromName ? `${email.fromName} <${email.fromAddress}>` : email.fromAddress;

  const rows: [string, React.ReactNode][] = [
    ['Message ID', summary.messageId],
    ['Created at', summary.createdAt
      ? `${summary.createdAt}${summary.deliveredAfter != null ? ` (Delivered after ${summary.deliveredAfter} second${summary.deliveredAfter === 1 ? '' : 's'})` : ''}`
      : '—'],
    ['From', fromLabel || '—'],
    ['To', email.toAddress || '—'],
    email.ccAddress ? ['Cc', email.ccAddress] as [string, React.ReactNode] : null,
    ['Subject', email.subject || '(no subject)'],
    summary.spf ? ['SPF', authValue(summary.spf)] as [string, React.ReactNode] : null,
    summary.dkim ? ['DKIM', authValue(summary.dkim)] as [string, React.ReactNode] : null,
    summary.dmarc ? ['DMARC', authValue(summary.dmarc)] as [string, React.ReactNode] : null,
  ].filter(Boolean) as [string, React.ReactNode][];

  const downloadOriginal = async () => {
    setSaving(true);
    try { await saveMessage(email.id, accountId); }
    finally { setSaving(false); }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(event) => trapDialogTab(event, dialog.current)}
        className="bg-card border border-border rounded-lg shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col m-4 focus:outline-none"
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between p-4 border-b border-border">
          <div className="flex items-center gap-2">
            <Code className="h-5 w-5 text-primary" />
            <h3 id={titleId} className="text-lg font-semibold">Original Message</h3>
            {loading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
          </div>
          <IconButton onClick={onClose} icon={<X className="h-5 w-5" />} tooltip="Close" />
        </div>

        {/* Modal Content */}
        <div className="flex-1 overflow-auto p-4 space-y-4">
          {/* Gmail-style structured header table */}
          <div className="border border-border rounded-lg overflow-hidden">
            <table className="w-full text-sm">
              <tbody>
                {rows.map(([label, value], i) => (
                  <tr key={label} className={i % 2 ? 'bg-muted/30' : ''}>
                    <td className="align-top px-4 py-2.5 text-muted-foreground font-medium w-40 whitespace-nowrap">{label}</td>
                    <td className="align-top px-4 py-2.5 break-all font-mono text-xs">{value}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Full raw source */}
          {failure ? (
            <div role="alert" className="text-sm text-amber-600 dark:text-amber-400">
              <p>{failure}</p>
              <button
                type="button"
                onClick={() => setAttempt(n => n + 1)}
                className="mt-2 px-3 py-1 text-sm bg-primary/10 hover:bg-primary/20 text-primary rounded transition-colors"
              >
                Try again
              </button>
            </div>
          ) : (
            <div>
              <div className="flex items-center gap-2 mb-2">
                <span className="text-sm font-medium text-muted-foreground">Raw Source (RFC822 — full headers + body):</span>
                {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
              </div>
              {loading ? (
                <div className="flex items-center gap-2 bg-muted/50 rounded-lg p-4 text-xs text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Fetching original message from server…
                </div>
              ) : (
                <pre className="bg-muted/50 rounded-lg p-4 text-xs font-mono overflow-x-auto whitespace-pre-wrap break-all max-h-[360px] overflow-y-auto">
                  {rawSource}
                </pre>
              )}
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="flex items-center justify-between gap-2 p-4 border-t border-border">
          <button
            onClick={() => void downloadOriginal()}
            disabled={!cached || saving}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-sm text-primary hover:bg-accent rounded-md transition-colors disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            Download Original
          </button>
          <div className="flex items-center gap-2">
            <CopyButton
              value={() => rawSource ?? ''}
              label="Copy to Clipboard"
              copiedLabel="Copied to clipboard"
              disabled={!cached}
            />
            <button
              onClick={onClose}
              className="px-4 py-2 text-sm bg-primary text-primary-foreground hover:bg-primary/90 rounded-md transition-colors"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
