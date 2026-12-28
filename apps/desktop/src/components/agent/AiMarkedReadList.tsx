import { Eye, MailOpen } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Tooltip } from '../Tooltip';

type Listed = NonNullable<Awaited<ReturnType<Window['electronAPI']['agent']['listAiMarkedRead']>>['data']>;

/**
 * "Show the N mails AI marked as read": automatic mark-as-read can only be trusted if
 * the user can see what it took out of their unread mail. Loads for the active account;
 * `refreshKey` changing loads it again. Nothing at all when there is nothing to show.
 */
export function AiMarkedReadList({ refreshKey, onOpen }: { refreshKey: number; onOpen?: (emailId: string) => void }) {
  const [data, setData] = useState<Listed | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let live = true;
    const load = window.electronAPI?.agent?.listAiMarkedRead;
    if (!load) return;
    load().then((result) => { if (live && result?.success && result.data) setData(result.data); }, () => { /* The list stays as it was. */ });
    return () => { live = false; };
  }, [refreshKey]);

  const markUnread = async (id: string) => {
    const result = await window.electronAPI.emails.markRead(id, false).catch(() => null);
    if (result?.success) setData((current) => current && { total: Math.max(0, current.total - 1), emails: current.emails.filter((email) => email.id !== id) });
  };

  if (!data || data.total === 0) return null;
  const title = `${data.total.toLocaleString()} ${data.total === 1 ? 'mail' : 'mails'} AI marked as read`;
  return (
    <section aria-label={title} className="rounded-xl border border-border bg-card overflow-hidden">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm hover:bg-accent/30 transition-colors">
        <Eye className="h-4 w-4 text-violet-500" aria-hidden="true" />
        <span className="font-medium">{open ? 'Hide' : 'Show'} the {title}</span>
        <span className="ml-auto text-xs text-muted-foreground">Check that nothing you wanted to see is among them</span>
      </button>
      {open && (
        <div className="divide-y divide-border border-t border-border max-h-96 overflow-y-auto">
          {data.emails.map((email) => (
            <div key={email.id} className="flex items-center gap-3 px-4 py-2.5 hover:bg-accent/30 transition-colors">
              <button type="button" onClick={() => onOpen?.(email.id)} className="flex-1 min-w-0 text-left">
                <div className="text-sm font-medium truncate">{email.fromName || email.fromAddress || 'Unknown sender'}</div>
                <div className="text-xs text-muted-foreground truncate">{email.subject || '(no subject)'}</div>
              </button>
              <Tooltip content="Mark as unread" delayMs={40}>
                <button type="button" onClick={() => { void markUnread(email.id); }} aria-label={`Mark as unread: ${email.subject || '(no subject)'}`}
                  className="p-1.5 rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground transition-colors">
                  <MailOpen className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </div>
          ))}
          {data.total > data.emails.length && (
            <p className="px-4 py-2 text-xs text-muted-foreground">The newest {data.emails.length.toLocaleString()} are shown.</p>
          )}
        </div>
      )}
    </section>
  );
}
