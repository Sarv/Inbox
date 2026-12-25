import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { findInboxFolder } from '@sarvinbox/core/folder-mapping';
import { logger } from '@sarvinbox/core/logger';
import {
  Sparkles,
  Tag,
  Play,
  ArrowRight,
  CheckCircle2,
  CircleDashed,
  Download,
  Loader2,
} from 'lucide-react';
import { useState, useEffect, useCallback } from 'react';

import { isAIAssistEnabled } from '../../services/agent-settings';
import { getDefaultProvider } from '../../services/ai-service';
import { useEmailStore } from '../../store/email-store';
import { openInboxCategory } from '../../utils/open-inbox-category';
import { useConfirm } from '../ConfirmDialog';

import { AIProgressPanel } from './AIProgressPanel';
import { planBodyDownload, targetForChoice, DOWNLOAD_BATCH } from './body-download-plan';
import type { AICategoryCounts, CategoryDefinition } from './types';
import { ICON_MAP, COLOR_MAP } from './types';

export function AIBoxDashboard({ onNavigateToCategory }: { onNavigateToCategory?: (category: string) => void } = {}) {
  const {
    aiCategoryCountsLastUpdate,
    aiProcessing,
    aiProcessingError,
    folders,
    processEmailsForAICategorization,
  } = useEmailStore();
  // The tiles count what a click on them lists: the Inbox, not archived mail as well.
  const inboxId = findInboxFolder(folders)?.id;

  const { choose, confirmDialog } = useConfirm();
  // AI Assist gates the manual run too (processEmailsForAICategorization checks
  // it), so say so here rather than leave a button that silently does nothing.
  const [aiAssistOn] = useState(isAIAssistEnabled);
  const [download, setDownload] = useState<{
    active: boolean; target: number; downloaded: number; remaining: number;
  } | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [categoryCounts, setCategoryCounts] = useState<AICategoryCounts>({});
  const [unprocessedCount, setUnprocessedCount] = useState<number>(0);
  const [categoryDefs, setCategoryDefs] = useState<CategoryDefinition[]>([]);
  const [breakdown, setBreakdown] = useState<{
    total: number;
    withBody: number;
    noBody: number;
    readSkipped: number;
    aiProcessed: number;
    closedWithoutAI: number;
    eligibleNow: number;
    unreadWithBody: number;
    unreadNoBody: number;
    agentPending: number;
    agentDone: number;
    pending: number;
  } | null>(null);

  // Load category definitions
  useEffect(() => {
    const loadDefs = async () => {
      try {
        const result = await window.electronAPI.ai.getCategoryDefinitions();
        if (result.success && result.data) {
          setCategoryDefs((result.data as CategoryDefinition[]).filter(d => d.isEnabled));
        }
      } catch (error) {
        logger.error('Failed to load category definitions', errorDiagnostic(error));
      }
    };
    loadDefs();
  }, [aiCategoryCountsLastUpdate]);

  // Load category counts
  useEffect(() => {
    if (!inboxId) return; // The folders are not known yet: no number yet, rather than a wrong one.
    let replaced = false;
    const loadCounts = async () => {
      try {
        const result = await window.electronAPI.ai.getCategoryCounts(inboxId);
        if (!replaced && result.success && result.data) {
          setCategoryCounts(result.data as AICategoryCounts);
        }
      } catch (error) {
        logger.error('Failed to load AI category counts', errorDiagnostic(error));
      }
    };
    loadCounts();
    const interval = setInterval(loadCounts, 30000);
    return () => { replaced = true; clearInterval(interval); };
  }, [aiCategoryCountsLastUpdate, inboxId]);

  // Load unprocessed count
  useEffect(() => {
    const loadUnprocessed = async () => {
      try {
        const result = await window.electronAPI.ai.getUnprocessedEmailCount();
        if (result.success && result.data !== undefined) {
          setUnprocessedCount(result.data);
        }
      } catch (error) {
        logger.error('Failed to load unprocessed count', errorDiagnostic(error));
      }
    };
    loadUnprocessed();
    const interval = setInterval(loadUnprocessed, 30000);
    return () => clearInterval(interval);
  }, [aiCategoryCountsLastUpdate]);

  // Load the per-bucket processing breakdown — explains why "100%
  // complete" can coexist with thousands of synced emails.
  useEffect(() => {
    const loadBreakdown = async () => {
      try {
        const anyApi = window.electronAPI as any;
        const res = await anyApi.ai?.getProcessingBreakdown?.();
        if (res?.success && res.data) setBreakdown(res.data);
      } catch (error) {
        logger.error('Failed to load AI processing breakdown', errorDiagnostic(error));
      }
    };
    loadBreakdown();
    const interval = setInterval(loadBreakdown, 30000);
    return () => clearInterval(interval);
  }, [aiCategoryCountsLastUpdate]);

  // Live progress of a manual body download, plus whatever run was already in
  // flight when this panel mounted (the user can navigate away and back).
  useEffect(() => {
    const api = window.electronAPI.emails;
    api.getBodyDownloadState?.().then((r) => {
      if (r?.success && r.data?.active) setDownload(r.data);
    }).catch(() => { /* best-effort */ });
    const off = api.onBodyDownloadProgress?.((state) => {
      setDownload(state.active ? state : null);
      // The run just finished — pull fresh counts so the rows the user was
      // watching actually move instead of waiting out the 30s poll.
      if (!state.active) useEmailStore.setState({ aiCategoryCountsLastUpdate: Date.now() });
    });
    return () => { off?.(); };
  }, []);

  const startBodyDownload = useCallback(async () => {
    const pending = breakdown?.unreadNoBody ?? 0;
    const plan = planBodyDownload(pending);
    if (plan.empty) return;
    setDownloadError(null);

    let target = plan.batch;
    if (plan.needsPrompt) {
      const choice = await choose({
        title: 'Download email bodies',
        message:
          `${plan.all.toLocaleString()} unread emails still need their body downloaded.\n\n`
          + `Downloading all of them is a long run against your mail server. `
          + `The AI automatically categorises only the newest ${DOWNLOAD_BATCH.toLocaleString()} `
          + `emails by date — older ones keep their body for search and wait for a `
          + `"Process More" run.`,
        confirmLabel: `Download ${plan.batch.toLocaleString()} first`,
        secondaryLabel: `Download all ${plan.all.toLocaleString()}`,
        cancelLabel: 'Cancel',
        destructive: false,
      });
      const chosen = targetForChoice(choice, plan);
      if (chosen === null) return;
      target = chosen;
    }

    const res = await window.electronAPI.emails.startBodyDownload?.(target);
    if (res?.success && res.data) setDownload(res.data);
    else setDownloadError(res?.error || 'Could not start the download.');
  }, [breakdown?.unreadNoBody, choose]);

  // Category badges count unread conversations and can overlap. Processing
  // counts are emails, so use the processing breakdown for this headline.
  const unreadCategoryCount = Object.values(categoryCounts).reduce((a, b) => a + b, 0);
  const totalCategorized = breakdown?.aiProcessed ?? unreadCategoryCount;
  const hasCategorizedEmails = totalCategorized > 0 || unreadCategoryCount > 0;
  // ONE outstanding number. The panel used to carry two — the categorizer's
  // "0 pending" next to the agent's "196 to go" — which are the same idea with
  // different scopes, and reading as a contradiction was the whole complaint.
  // Falls back to the categorizer's own count until the breakdown loads.
  // Falling back to the categorizer's count ALONE was wrong, and wrong in the
  // worst direction: in dev the renderer hot-reloads while the main process
  // keeps an older bundle, so `pending` goes missing exactly when the two
  // halves disagree — and the panel then showed "0 pending · 100% complete"
  // beside "Waiting for priority + actions: 99", which is the contradiction
  // this whole change exists to remove. Sum both queues instead: it slightly
  // over-counts an email owed by both, and over-reporting outstanding work is
  // the safe direction for a progress bar.
  const pendingCount = breakdown?.pending
    ?? ((breakdown?.agentPending ?? 0) + unprocessedCount);
  const totalEmails = totalCategorized + pendingCount;
  // Rounded down: 100% only when nothing is waiting.
  const progressPercent = totalEmails > 0 ? Math.floor((totalCategorized / totalEmails) * 100) : 0;
  // Nothing is on its way to the AI, so there is no progress to show.
  const aiRuns = aiAssistOn && !!getDefaultProvider();

  return (
    <div className="w-full min-w-0 space-y-4">
      {confirmDialog}
      {/* Live AI Processing Panel */}
      {aiProcessing && <AIProgressPanel />}

      {/* Stats bar — always visible */}
      {!aiProcessing && (
        <div className="bg-card border border-border rounded-lg p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Sparkles className="h-5 w-5 text-purple-500" />
              <h3 className="text-sm font-semibold">AI Email Processing</h3>
            </div>
            <button
              onClick={() => processEmailsForAICategorization()}
              disabled={!aiAssistOn}
              className="flex items-center gap-2 px-3 py-1.5 bg-purple-500 text-white rounded-lg text-sm font-medium hover:bg-purple-600 transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-purple-500"
            >
              <Play className="h-3.5 w-3.5" />
              {totalCategorized > 0 ? 'Process More' : 'Start Processing'}
            </button>
          </div>
          {!aiAssistOn && (
            <p data-testid="ai-assist-off-note" className="text-xs text-muted-foreground mb-3">
              AI Assist is off, so no mail is sent to your AI provider for sorting. Turn it on in AI → Email Agent.
            </p>
          )}
          {aiProcessingError && (
            <p data-testid="ai-processing-error" role="alert" className="text-xs text-red-500 mb-3">
              {aiProcessingError}
            </p>
          )}

          {/* Progress bar */}
          {aiRuns && (
            <div data-testid="ai-progress" className="h-2 bg-muted rounded-full overflow-hidden mb-2">
              <div
                className="h-full bg-purple-500 transition-all duration-500"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          )}

          {/* Stats */}
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <div className="flex items-center gap-4">
              <span className="flex items-center gap-1">
                <CheckCircle2 className="h-3.5 w-3.5 text-green-500" />
                {totalCategorized.toLocaleString()} sorted by the AI
              </span>
              {aiRuns && (
                <span className="flex items-center gap-1">
                  <CircleDashed className="h-3.5 w-3.5 text-amber-500" />
                  {pendingCount.toLocaleString()} pending
                </span>
              )}
            </div>
            {aiRuns && <span>{progressPercent}% complete</span>}
          </div>

          {/* Transparency breakdown — explains why "100% complete" can
              coexist with thousands of synced emails. The categorizer's
              eligible pool is much smaller than the mailbox because of
              the body-fetch backlog and the read-skip policy. */}
          {breakdown && (
            <div className="mt-4 pt-4 border-t border-border">
              <div className="flex items-center justify-between mb-2">
                <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                  Processing breakdown
                </h4>
                {aiRuns && (
                  <span className="text-[10px] text-muted-foreground">
                    Why "100%" doesn't mean "all your emails"
                  </span>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-xs">
                <BreakdownRow label="Total emails synced"             value={breakdown.total} />
                <BreakdownRow label="Bodies actually downloaded"      value={breakdown.withBody} />
                <BreakdownRow label="Bodies NOT downloaded yet"       value={breakdown.noBody} tone={breakdown.noBody > 0 ? 'warn' : undefined} />
                <BreakdownRow label="Read emails (skipped by policy)" value={breakdown.readSkipped} />
                {/* NOT a queue — it counts unread mail with a body whether or
                    not the AI has finished with it, so it does not fall as work
                    completes. Labelling it "eligible pool" made it contradict
                    the 100% bar directly above: 212 "remaining" next to "0
                    pending". "Waiting for the AI" is the row below. */}
                <BreakdownRow label="Unread, body downloaded"         value={breakdown.unreadWithBody} />
                <BreakdownRow label="Unread, body still missing"      value={breakdown.unreadNoBody} tone={breakdown.unreadNoBody > 0 ? 'warn' : undefined} />
                <BreakdownRow label="Sorted by the AI"                value={breakdown.aiProcessed} />
                <BreakdownRow label="Not sorted by the AI (AI off, skipped or no answer)" value={breakdown.closedWithoutAI ?? 0} />
                <BreakdownRow label="Waiting to be categorised"       value={breakdown.eligibleNow} tone={breakdown.eligibleNow > 0 ? 'info' : undefined} />
                <BreakdownRow label="Waiting for priority + actions (current processing window)" value={breakdown.agentPending} tone={breakdown.agentPending > 0 ? 'info' : undefined} />
                <BreakdownRow label="Gone through, with or without the AI (all synced mail)" value={breakdown.agentDone} />
              </div>
              {breakdown.unreadNoBody > 0 && (
                <div className="mt-3 flex items-start justify-between gap-3">
                  <div className="text-[11px] text-muted-foreground">
                    {download?.active ? (
                      <>
                        Downloading bodies — {download.downloaded.toLocaleString()} of{' '}
                        {download.target.toLocaleString()} done. They become eligible for the AI
                        as each one lands.
                      </>
                    ) : (
                      <>
                        {breakdown.unreadNoBody.toLocaleString()} unread emails are waiting for
                        their bodies. Background prefetch picks them up slowly — download them now
                        to make them eligible for the AI.
                      </>
                    )}
                    {downloadError && (
                      <div className="mt-1 text-amber-600 dark:text-amber-400">{downloadError}</div>
                    )}
                  </div>
                  {download?.active ? (
                    <button
                      onClick={async () => {
                        const res = await window.electronAPI.emails.stopBodyDownload?.();
                        if (res?.success) setDownload(null);
                      }}
                      className="shrink-0 flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border text-[11px] font-medium hover:bg-muted/50 transition-colors"
                    >
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Stop
                    </button>
                  ) : (
                    <button
                      onClick={startBodyDownload}
                      className="shrink-0 flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-primary text-primary-foreground text-[11px] font-medium hover:bg-primary/90 transition-colors"
                    >
                      <Download className="h-3 w-3" />
                      Download bodies
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Empty state — no emails categorized yet */}
      {!hasCategorizedEmails && !aiProcessing && (
        <div className="text-center py-8 text-muted-foreground">
          <p className="text-sm">No categories yet. Click "Start Processing" above to categorize your latest emails.</p>
        </div>
      )}

      {/* Dynamic category cards */}
      {hasCategorizedEmails && (
        <div className="space-y-3">
          <h2 className="text-sm font-semibold">Unread conversations in the Inbox by category</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {categoryDefs.map((def) => {
            const Icon = ICON_MAP[def.icon] || Tag;
            const colorSet = COLOR_MAP[def.color] || COLOR_MAP.blue;
            const count = categoryCounts[def.slug] || 0;

            return (
              <button
                key={def.slug}
                onClick={() => {
                  if (onNavigateToCategory) onNavigateToCategory(def.slug);
                  else void openInboxCategory(def.slug);
                }}
                className={`flex items-start gap-3 p-4 rounded-lg border text-left transition-colors hover:bg-accent/50 ${
                  count > 0 ? `${colorSet.bg} ${colorSet.border}` : 'bg-card border-border'
                }`}
              >
                <div className={`p-2 rounded-lg ${count > 0 ? colorSet.bg : 'bg-muted'}`}>
                  <Icon className={`h-5 w-5 ${count > 0 ? colorSet.text : 'text-muted-foreground'}`} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">{def.name}</span>
                    <span className={`text-lg font-bold ${count > 0 ? colorSet.text : 'text-muted-foreground'}`}>
                      {count}
                    </span>
                  </div>
                  {def.description && (
                    <p className="text-xs text-muted-foreground mt-0.5">{def.description}</p>
                  )}
                </div>
                {count > 0 && (
                  <ArrowRight className="h-4 w-4 text-muted-foreground mt-2 flex-shrink-0" />
                )}
              </button>
            );
          })}
          </div>
        </div>
      )}
    </div>
  );
}

function BreakdownRow({ label, value, tone }: { label: string; value: number; tone?: 'warn' | 'info' }) {
  const valueClass =
    tone === 'warn' ? 'text-amber-600 dark:text-amber-400 font-medium' :
    tone === 'info' ? 'text-blue-600 dark:text-blue-400 font-medium' :
    'text-foreground';
  return (
    <div className="flex items-center justify-between py-1 border-b border-border/30 last:border-b-0 sm:border-b-0">
      <span className="text-muted-foreground">{label}</span>
      <span className={`tabular-nums ${valueClass}`}>{value.toLocaleString()}</span>
    </div>
  );
}
