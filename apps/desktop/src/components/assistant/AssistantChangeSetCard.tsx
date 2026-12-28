import { CheckCircle2, Clock3, ShieldAlert, Undo2 } from 'lucide-react';
import { useEffect, useId, useState } from 'react';

import type { InboxAssistantSource } from '../../types/inbox-assistant';
import type { InboxAgentChangeItem, InboxAgentChangeSet, InboxAgentUndoRequest } from '../../types/inbox-assistant-changes';

import { undoRequestNote } from './undo-request-note';
import './assistant-review.css';

/**
 * One change set the Inbox Agent prepared (or applied under "Approve for
 * me"): what it changes, on which emails, and the user's decision. Protected
 * emails start unticked with the reason shown; nothing changes until Approve.
 */

export interface AssistantChangeSetCardProps {
  changeSet: InboxAgentChangeSet;
  busy: boolean;
  processingIds?: string[];
  onDecision: (decision: 'approve' | 'cancel' | 'undo', itemIds?: string[]) => void;
  onOpen: (source: InboxAssistantSource) => void;
  /**
   * Shown again under a later answer because the agent undid it or asked to
   * (an undo request): only its Undo is offered, with no Approve, Cancel,
   * Retry or tick boxes.
   */
  undoOnly?: InboxAgentUndoRequest['outcome'];
}

const PAGE = 50;
type Filter = 'All' | 'Selected' | 'Unselected' | 'Protected';

const itemStatus: Record<Exclude<InboxAgentChangeItem['status'], 'pending'>, string> = {
  applied: 'Done', queued: 'Will sync', unchanged: 'Already as asked', failed: 'Failed', skipped: 'Left out', undone: 'Undone',
};

function count(value: number, noun: string, plural = `${noun}s`): string {
  return `${value} ${value === 1 ? noun : plural}`;
}

function sourceDate(value: number): string {
  const date = new Date(value * 1000);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : 'Date unavailable';
}

function sourceFor(item: InboxAgentChangeItem): InboxAssistantSource {
  return {
    id: item.id, kind: 'message', accountId: item.accountId, accountEmail: item.accountEmail,
    emailId: item.emailId, threadId: item.threadId, date: item.date,
    subject: item.subject, from: item.from, to: [], folder: '', sent: false, excerpt: item.reason ?? '',
  };
}

const changed = (item: InboxAgentChangeItem) => item.status === 'applied' || item.status === 'queued';

function statusLine(set: InboxAgentChangeSet, now: number): string {
  const tally = (status: InboxAgentChangeItem['status']) => set.items.filter(item => item.status === status).length;
  const done = set.items.filter(changed).length;
  const parts = [
    done ? `${count(done, 'email')} changed` : '',
    tally('queued') ? `${tally('queued')} will sync when the account is online` : '',
    tally('unchanged') ? `${tally('unchanged')} already as asked` : '',
    tally('undone') ? `${tally('undone')} undone` : '',
    tally('failed') ? `${tally('failed')} failed` : '',
  ].filter(Boolean);
  const leftOut = tally('skipped');
  const skipped = leftOut ? ` · ${leftOut} left out` : '';
  switch (set.status) {
    case 'pending': return set.approveBy > now ? 'Waiting for your approval. Nothing has changed yet.' : 'This expired before it was approved. Nothing was changed.';
    case 'expired': return 'This expired before it was approved. Nothing was changed.';
    case 'cancelled': return parts.length ? `Cancelled · ${parts.join(' · ')}` : 'Cancelled. Nothing was changed.';
    case 'undone': return `Undone · ${parts.join(' · ') || 'nothing left changed'}`;
    default: return `${set.autoApplied ? 'Applied for you' : 'Applied'} · ${parts.join(' · ') || 'nothing needed changing'}${skipped}`;
  }
}

export function AssistantChangeSetCard({ changeSet, busy, processingIds, onDecision, onOpen, undoOnly }: AssistantChangeSetCardProps) {
  const headingId = useId();
  const listId = useId();
  const [now, setNow] = useState(() => Date.now());
  const [shown, setShown] = useState(PAGE);
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('All');
  const initial = () => new Set(changeSet.items.filter(item => item.status === 'pending' && !item.protectedReason).map(item => item.id));
  const [selection, setSelection] = useState(() => ({ id: changeSet.id, ids: initial() }));
  // A refreshed card (after a decision) starts from its own pending rows.
  const selected = processingIds ? new Set(processingIds) : selection.id === changeSet.id ? selection.ids : initial();
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const pending = changeSet.items.filter(item => item.status === 'pending');
  const failed = changeSet.items.filter(item => item.status === 'failed');
  const undoable = changeSet.items.filter(changed);
  const canApprove = !undoOnly && ['pending', 'partial'].includes(changeSet.status) && changeSet.approveBy > now && (pending.length > 0 || failed.length > 0);
  const canUndo = ['applied', 'partial'].includes(changeSet.status) && changeSet.undoBy > now && undoable.length > 0;
  const undoNote = undoOnly && undoRequestNote(undoOnly, { canUndo, undone: changeSet.status === 'undone' });
  // What approving also does is no longer true of a set that was undone, cancelled or not approved in time.
  const noteStands = changeSet.status === 'pending' ? changeSet.approveBy > now : changeSet.status === 'applied' || changeSet.status === 'partial';
  const chosen = pending.filter(item => selected.has(item.id));
  const protectedChosen = chosen.filter(item => item.protectedReason).length;
  const protectedCount = changeSet.items.filter(item => item.protectedReason && item.status === 'pending').length;

  const reviewing = canApprove && pending.length > 0;
  const activeFilter = reviewing ? filter : 'All';
  const needle = query.trim().toLowerCase();
  const matches = changeSet.items.filter(item => {
    if (activeFilter === 'Protected' && !item.protectedReason) return false;
    if (activeFilter === 'Selected' && (item.status !== 'pending' || !selected.has(item.id))) return false;
    if (activeFilter === 'Unselected' && (item.status !== 'pending' || selected.has(item.id))) return false;
    return !needle || [item.subject, item.from, item.accountEmail, item.reason, item.protectedReason, item.detail]
      .some(field => field?.toLowerCase().includes(needle));
  });
  const visible = matches.slice(0, shown);
  const hiddenChosen = chosen.length - visible.filter(item => item.status === 'pending' && selected.has(item.id)).length;
  const large = changeSet.items.length > 10;

  function selectMatches(include: boolean) {
    if (busy || !reviewing) return;
    const next = new Set(selected);
    for (const item of matches) {
      if (item.status !== 'pending') continue;
      if (!include) next.delete(item.id);
      else if (!item.protectedReason) next.add(item.id);
    }
    setSelection({ id: changeSet.id, ids: next });
  }

  function toggle(item: InboxAgentChangeItem) {
    if (busy || !canApprove) return;
    const next = new Set(selected);
    if (next.has(item.id)) next.delete(item.id); else next.add(item.id);
    setSelection({ id: changeSet.id, ids: next });
  }

  return (
    <section aria-labelledby={headingId} data-approval-card={undoOnly ? undefined : changeSet.id} className="assistant-surface assistant-review min-w-0 overflow-clip rounded-xl border border-border bg-background">
      <div className="assistant-review-header">
        <div className="assistant-review-heading">
          <div className="min-w-0">
            <h3 id={headingId} className="assistant-review-title">{changeSet.action === 'trash' ? `Trash review · ${count(changeSet.items.length, 'email')} proposed` : changeSet.summary}</h3>
            <p role="status" className="assistant-review-subtitle">{processingIds ? `Processing ${processingIds.length} of ${changeSet.items.length} proposed emails…` : statusLine(changeSet, now)}</p>
            {undoNote && <p className="mt-1 text-xs font-medium leading-5">{undoNote}</p>}
            {changeSet.note && noteStands && <p className="mt-1 text-xs leading-5 text-muted-foreground">{changeSet.note}</p>}
            {protectedCount > 0 && canApprove && <p className="mt-1 flex items-start gap-1.5 text-xs leading-5 text-muted-foreground"><ShieldAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />{count(protectedCount, 'email')} {protectedCount === 1 ? 'is' : 'are'} protected and left unticked by default. Tick {protectedCount === 1 ? 'it' : 'them'} only if you are sure.</p>}
          </div>
        </div>
      </div>

      {large && <div data-expanded={expanded} className="assistant-review-tools bg-background">
        <div className="flex flex-wrap items-center gap-2">
          <input type="search" aria-label="Search emails in this change" value={query} placeholder="Search subject, sender, account or reason"
            onChange={event => { setQuery(event.target.value); setShown(PAGE); }}
            className="min-w-0 flex-1 basis-52 rounded-md border border-border bg-background px-2 py-1.5 text-xs" />
          {reviewing && <select aria-label="Filter emails in this change" value={activeFilter}
            onChange={event => { setFilter(event.target.value as Filter); setShown(PAGE); }}
            className="rounded-md border border-border bg-background px-2 py-1.5 text-xs">
            <option>All</option><option>Selected</option><option>Unselected</option><option>Protected</option>
          </select>}
          <button type="button" aria-controls={listId} aria-expanded={expanded} className="assistant-review-text-button" onClick={() => setExpanded(!expanded)}>{expanded ? 'Collapse list' : 'Expand list'}</button>
        </div>
        <div className="assistant-review-selection-tools">
          <span role="status" className="text-xs">{reviewing && <strong>{chosen.length} selected · </strong>}Showing {visible.length} of {changeSet.items.length}{matches.length !== changeSet.items.length && ` · ${matches.length} matching`}</span>
          {(query || activeFilter !== 'All') && <button type="button" className="assistant-review-text-button" onClick={() => { setQuery(''); setFilter('All'); setShown(PAGE); }}>Clear filters</button>}
          {reviewing && <>
            <button type="button" className="assistant-review-text-button" disabled={busy || !matches.some(item => item.status === 'pending' && !item.protectedReason && !selected.has(item.id))} onClick={() => selectMatches(true)}>Select all unprotected matches</button>
            <button type="button" className="assistant-review-text-button" disabled={busy || !matches.some(item => item.status === 'pending' && selected.has(item.id))} onClick={() => selectMatches(false)}>Deselect all matches</button>
          </>}
        </div>
      </div>}
      <div id={listId} role="region" aria-label="Emails in this change" tabIndex={0} data-expanded={expanded} className="assistant-review-list border-t border-border">
        {!matches.length && <p className="p-4 text-xs text-muted-foreground">No emails match these filters.</p>}
      <ul className="divide-y divide-border">
        {visible.map(item => {
          const isSelected = item.status === 'pending' && selected.has(item.id);
          return <li key={item.id} data-selected={isSelected} className="assistant-review-item min-w-0">
            {!undoOnly && <label className="assistant-review-select-target"><input type="checkbox" checked={isSelected} disabled={busy || !canApprove || item.status !== 'pending'} onChange={() => toggle(item)} aria-label={`Include: ${item.subject} (${item.accountEmail})`} className="assistant-review-checkbox h-4 w-4 accent-primary disabled:opacity-40" /></label>}
            <div className="assistant-review-item-content">
              <div className="assistant-review-item-heading">
                <button type="button" onClick={() => onOpen(sourceFor(item))} aria-label={`Open email: ${item.subject} (${item.accountEmail})`} className="assistant-review-subject">{item.subject}</button>
                {item.status !== 'pending' && <span className={`assistant-review-status ${item.status === 'failed' ? 'text-destructive' : changed(item) || item.status === 'undone' ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'}`}>
                  {item.status === 'applied' && <CheckCircle2 aria-hidden="true" className="h-3 w-3" />}{item.status === 'queued' && <Clock3 aria-hidden="true" className="h-3 w-3" />}{itemStatus[item.status]}
                </span>}
              </div>
              <p title={`${item.from} · ${item.accountEmail}`} className="assistant-review-sender">{item.from} · {sourceDate(item.date)}{large && ` · ${item.accountEmail}`}</p>
              {item.reason && <p className="assistant-review-reason">{item.reason}</p>}
              {item.protectedReason && <p className="assistant-review-reason flex items-start gap-1.5"><ShieldAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>Protected: {item.protectedReason}</span></p>}
              {item.detail && <p className="text-xs text-muted-foreground">{item.detail}</p>}
            </div>
          </li>;
        })}
      </ul>
        {matches.length > shown && <div className="px-4 py-2"><button type="button" onClick={() => setShown(value => value + PAGE)} className="assistant-review-text-button">Show {Math.min(PAGE, matches.length - shown)} more of {matches.length}</button></div>}
      </div>

      {(canApprove || canUndo) && <div role="group" aria-label="Change actions" data-expanded={expanded} className="assistant-review-footer border-t border-border bg-card">
        {canApprove && pending.length > 0 && <p aria-live="polite" className="text-xs font-medium">{count(chosen.length, 'email')} selected{protectedChosen ? ` · ${protectedChosen} protected` : ''} · {pending.length - chosen.length} unselected{hiddenChosen > 0 && ` · Includes ${hiddenChosen} selected outside this view`}</p>}
        <div className="assistant-review-action-row">
          <div className="assistant-review-primary-group">
            {canApprove && pending.length > 0 && <button type="button" disabled={busy || chosen.length === 0} onClick={() => onDecision('approve', chosen.map(item => item.id))} className="assistant-review-button assistant-primary-action bg-primary text-primary-foreground">{large && changeSet.action === 'trash' ? `Move ${count(chosen.length, 'email')} to Trash` : chosen.length === pending.length ? 'Approve' : 'Approve selected'}</button>}
            {canApprove && pending.length === 0 && failed.length > 0 && <button type="button" disabled={busy} onClick={() => onDecision('approve', failed.map(item => item.id))} className="assistant-review-button assistant-primary-action bg-primary text-primary-foreground">Retry {count(failed.length, 'failed email')}</button>}
          </div>
          <div className="assistant-review-secondary">
            {canApprove && pending.length > 0 && <button type="button" disabled={busy} onClick={() => onDecision('cancel')} className="assistant-review-button">{changeSet.status === 'pending' ? 'Cancel' : 'Leave the rest'}</button>}
            {canUndo && <button type="button" disabled={busy} onClick={() => onDecision('undo')} className="assistant-review-button"><Undo2 aria-hidden="true" className="h-3.5 w-3.5" />Undo {count(undoable.length, 'email')}</button>}
          </div>
        </div>
      </div>}
    </section>
  );
}
