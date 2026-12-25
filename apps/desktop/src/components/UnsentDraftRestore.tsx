import { failureCause } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { PenLine, X } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';

import { isOnScreen } from '../hooks/useUnsentJournal';
import { requestConfirm } from '../store/confirm-service';
import { useEmailStore } from '../store/email-store';
import { tellAboutUnsent, useUnsentMessages } from '../store/unsent-messages';
import type { UnsentMessageSummary } from '../types/unsent-message';
import { dateAndTime } from '../utils/clock';
import { restoreUnsentMessage } from '../utils/restore-unsent-message';

import { Tooltip } from './Tooltip';

const log = createLogger('UnsentDraftRestore');

const KIND = { new: 'New message', reply: 'Reply', replyAll: 'Reply', forward: 'Forward' } as const;

/**
 * Offers back what was being written when the app closed: every message the
 * journal still holds that no composer shows. It never opens one by itself and
 * never drops one; "Not now" only puts the offer away until the next start.
 *
 * It also says when the message being written cannot be kept.
 */
export function UnsentDraftRestore() {
  const hasAccounts = useEmailStore((s) => s.accounts.length > 0);
  const { notice, changed, dismissNotice } = useUnsentMessages();
  const [messages, setMessages] = useState<UnsentMessageSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  /** Somebody who takes a message back goes on writing it: no other question for the rest of this run. */
  const [restored, setRestored] = useState(false);

  // Accounts first: without one there is no mailbox to open a message in.
  useEffect(() => {
    if (!hasAccounts || !window.electronAPI.composeJournal) return undefined;
    let current = true;
    setReading(true);
    window.electronAPI.composeJournal.list().then((result) => {
      if (!current) return;
      if (result.success) setMessages((result.data ?? []).filter((message) => !isOnScreen(message.composeId)));
      else tellAboutUnsent(result.error ?? 'Could not read your unsent messages.');
    }).catch((error) => log.warn(`could not list unsent messages (${failureCause(error)})`))
      .finally(() => { if (current) setReading(false); });
    return () => { current = false; };
  }, [hasAccounts, changed]);

  const onOffer = reading || restored || notice !== null || messages.length > 0;
  useEffect(() => { useUnsentMessages.setState({ onOffer }); }, [onOffer]);

  const drop = (composeId: string) => setMessages((all) => all.filter((message) => message.composeId !== composeId));

  const restore = useCallback(async (composeId: string) => {
    setBusy(true);
    dismissNotice();
    try {
      const result = await window.electronAPI.composeJournal.open(composeId);
      if (!result.success || !result.data) {
        tellAboutUnsent(result.error ?? 'Could not open the unsent message.');
        return;
      }
      const lost = await restoreUnsentMessage(result.data);
      drop(composeId);
      setRestored(true);
      if (lost.length > 0) tellAboutUnsent(lost.join(' '));
    } catch (error) {
      log.warn(`could not restore an unsent message (${failureCause(error)})`);
      tellAboutUnsent('Could not open the unsent message.');
    } finally {
      setBusy(false);
    }
  }, [dismissNotice]);

  const discard = async (composeId: string) => {
    if (!await requestConfirm({ title: 'Discard this message?', message: 'What you wrote will be gone. This cannot be undone.', confirmLabel: 'Discard', destructive: true })) return;
    const result = await window.electronAPI.composeJournal.forget(composeId);
    if (result.success) drop(composeId);
    else tellAboutUnsent(result.error ?? 'Could not discard the unsent message.');
  };

  if (!notice && messages.length === 0) return null;

  return (
    // At the top: the Send button of every composer is further down.
    <div role="status" className="fixed top-4 left-1/2 -translate-x-1/2 z-[190] w-[420px] max-w-[calc(100vw-2rem)] bg-card border border-border rounded-lg shadow-2xl divide-y divide-border">
      {notice && <Row label="Close" onClose={dismissNotice}><p className="text-sm">{notice}</p></Row>}
      {messages.length > 0 && (
        <Row label="Not now" onClose={() => setMessages([])}>
          <p className="text-sm font-medium">You have {messages.length === 1 ? 'an unsent message' : `${messages.length} unsent messages`}</p>
          <ul className="mt-2 max-h-56 overflow-y-auto flex flex-col gap-2">
            {messages.map((message) => (
              <li key={message.composeId} className="flex items-center gap-2">
                <div className="flex-1 min-w-0">
                  <div className="text-sm truncate">{message.encrypted ? 'Encrypted message' : message.subject?.trim() || '(no subject)'}</div>
                  <div className="text-xs text-muted-foreground truncate">
                    {[KIND[message.mode], message.to && `to ${message.to}`, dateAndTime(message.savedAt)].filter(Boolean).join(' · ')}
                  </div>
                </div>
                <button type="button" disabled={busy} onClick={() => void restore(message.composeId)} className="px-2.5 py-1 text-xs font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50">Restore</button>
                <button type="button" disabled={busy} onClick={() => void discard(message.composeId)} className="px-2.5 py-1 text-xs rounded-md hover:bg-accent disabled:opacity-50">Discard</button>
              </li>
            ))}
          </ul>
        </Row>
      )}
    </div>
  );
}

function Row({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3 p-3">
      <div className="p-1.5 bg-primary/10 rounded-md shrink-0"><PenLine className="h-4 w-4 text-primary" /></div>
      <div className="flex-1 min-w-0">{children}</div>
      <Tooltip content={label} delayMs={40}>
        <button type="button" aria-label={label} onClick={onClose} className="p-1 rounded hover:bg-accent">
          <X className="h-4 w-4 text-muted-foreground" />
        </button>
      </Tooltip>
    </div>
  );
}
