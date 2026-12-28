import type { RemovalImpact } from './useRemovalImpact';

const listed = (parts: Array<[count: number, one: string, many: string]>): string =>
  parts.filter(([count]) => count > 0).map(([count, one, many]) => `${count} ${count === 1 ? one : many}`).join(', ');

/**
 * The remove dialog's lines about what is lost with the account: messages that
 * were never sent, and what the user set up here. None of it comes back when the
 * account is added again. Nothing is shown when there is nothing to lose; what
 * could not be counted is said, not shown as nothing.
 */
export function RemovalImpactNote({ impact, onOpenOutbox }: { impact: RemovalImpact; onOpenOutbox: () => void }) {
  if (impact === 'counting') {
    return <p role="status" className="text-sm text-muted-foreground mb-3">Checking for messages that have not been sent…</p>;
  }
  const unsent = impact === 'unknown' ? '' : listed([
    [impact.scheduled, 'scheduled', 'scheduled'],
    [impact.waiting, 'waiting', 'waiting'],
    [impact.failed, 'failed', 'failed'],
    [impact.unfinished, 'not finished', 'not finished'],
    [impact.localDrafts, 'draft that is only on this computer', 'drafts that are only on this computer'],
  ]);
  // The Outbox does not hold what is still being written.
  const inOutbox = impact === 'unknown' || impact.scheduled + impact.waiting + impact.failed > 0;
  const others = impact === 'unknown' ? '' : listed([
    [impact.filters, 'filter', 'filters'],
    [impact.labels, 'label', 'labels'],
    [impact.snoozes, 'snoozed conversation', 'snoozed conversations'],
    [impact.followUps, 'follow-up', 'follow-ups'],
  ]);
  return (
    <>
      {(impact === 'unknown' || unsent) && (
        <div role="alert" className="mb-3 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm">
          <p>
            {impact === 'unknown'
              ? 'Sarv Inbox could not check what else is lost. Messages of this account that are scheduled, waiting to be sent or not finished will be deleted and not sent, and so will its drafts that are only on this computer, its filters, labels, snoozes and follow-ups.'
              : `Messages that will be deleted and not sent: ${unsent}.`}
          </p>
          {inOutbox && (
            <button type="button" onClick={onOpenOutbox} className="mt-2 rounded border border-amber-500/30 px-2 py-1 text-xs font-medium hover:bg-amber-500/20">
              Open Outbox
            </button>
          )}
        </div>
      )}
      {others && <p className="text-sm text-muted-foreground mb-3">Also deleted from this device: {others}.</p>}
    </>
  );
}
