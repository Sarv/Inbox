import { Activity, AlertCircle, ArrowUp, Bot, Check, ChevronDown, Circle, FileText, Inbox, LayoutDashboard, ListFilter, Loader2, Mail, MailCheck, MailPlus, Menu, Pencil, Plus, RotateCcw, Search, Square, X } from 'lucide-react';
import { useCallback, useEffect, useEffectEvent, useRef, useState, type FormEvent, type ReactNode } from 'react';

import '../../styles/assistant-theme.css';
import './assistant-composer.css';

import { requestConfirm } from '../../store/confirm-service';
import type {
  InboxAssistantAccount,
  InboxAssistantActionMode,
  InboxAssistantAccountCoverage,
  InboxAssistantActivity,
  InboxAssistantChat,
  InboxAssistantChatSummary,
  InboxAssistantDraft,
  InboxAssistantExchange,
  InboxAssistantRunRecord,
  InboxAssistantSource,
} from '../../types/inbox-assistant';
import type { InboxAgentChangeSet, InboxAgentChangeSetRequest, InboxAgentSettingChange, InboxAgentUndoRequest } from '../../types/inbox-assistant-changes';
import type { LocalCalendarAvailabilityRequest, LocalCalendarOpenEvent } from '../../types/local-calendar';
import { formatDateTime } from '../../utils/clock';
import { ACTION_MODE_DESCRIPTION, mailDecisionLabel, waitingApproval } from '../../utils/inbox-assistant-approval';
import { AccountSelectorTrigger } from '../AccountSelectorTrigger';

import { AssistantChangeSetCard } from './AssistantChangeSetCard';
import { AssistantDashboard } from './AssistantDashboard';
import { AssistantDiagnostics } from './AssistantDiagnostics';
import { AssistantSettingChangeCard } from './AssistantSettingChangeCard';
import { AssistantUsage } from './AssistantUsage';
import { ChatSidebar } from './ChatSidebar';
import { MeetingDraftFields } from './MeetingDraftFields';

export interface InboxAssistantViewState {
  chatId: string | null;
  title: string;
  requestId: string | null;
  running: boolean;
  status: string;
  /** A live user decision, never inferred from saved recommendations. */
  attentionId?: string | null;
  /** Every card that waits, the one above included: ids joined by a space. */
  waiting?: string;
  /** The chats are read: `waiting` names every card there is. False while that is not known. */
  loaded?: boolean;
  /** How the last work of this window ended ("Request failed"), whichever chat it was in; null when that is not known. */
  ended?: string | null;
}

/** A chat to bring up, and the card in it to bring into view. A new `turn` asks again. */
export interface AssistantReveal { turn: number; chatId: string | null; cardId: string | null }

export interface InboxAssistantProps {
  onNavigateToSource?: (source: InboxAssistantSource) => void;
  onReplyToSource?: (source: InboxAssistantSource) => void;
  sourcePane?: ReactNode;
  onCloseSourcePane?: () => void;
  onOpenDraft?: (draft: InboxAssistantDraft) => void;
  defaultDraftAccountId?: string;
  onMailChanged?: () => void;
  onOpenCalendarEvent?: (event: LocalCalendarOpenEvent) => void;
  initialView?: 'overview' | 'conversation';
  compact?: boolean;
  visible?: boolean;
  /** Asked for from outside: this chat, at this card. */
  reveal?: AssistantReveal | null;
  /** Changes when an account is added to the app or removed from it. */
  accountKey?: string;
  onStateChange?: (state: InboxAssistantViewState) => void;
}

const starterQuestions = [
  'How much was the last invoice I received?',
  'Find the latest quotation I sent and any revisions.',
  'What did I agree with this customer?',
];
const starterActions = [
  { title: 'Review unread', description: 'Find low-value mail to mark as read.', question: 'Review my unread emails and mark low-value conversations as read.', Icon: MailCheck },
  { title: 'Review uncategorized', description: 'Suggest what to mark as read in mail that sorting missed.', question: 'Review my uncategorized unread emails.', Icon: ListFilter },
  { title: 'Find an answer', description: 'Search emails and attachments across accounts.', question: 'How much was the last invoice I received?', Icon: Search },
  { title: 'Find what needs a reply', description: 'Locate customer requests and open conversations.', question: 'Which recent customer emails need a response?', Icon: Inbox },
];

function formatDate(value: number): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
    : 'Date unavailable';
}

function Coverage({ accounts }: { accounts: InboxAssistantAccountCoverage[] }) {
  if (accounts.length === 0) return null;
  return (
    <section aria-label="Search coverage" className="border-t border-border pt-4 text-xs">
      <h4 className="font-medium">Search coverage · {accounts.filter(account => account.status === 'searched').length} of {accounts.length} accounts searched</h4>
      <ul className="mt-3 space-y-3">
        {accounts.map(account => (
          <li key={account.accountId} className="space-y-1">
            <p className="font-medium text-foreground">{account.email}</p>
            <p className="text-muted-foreground">
              {account.status === 'unavailable'
                ? 'Account unavailable — its emails were not reviewed.'
                : `${account.reviewedMessages} of ${account.matchedMessages} matching messages reviewed · ${account.attachmentsRead} attachments read`}
            </p>
            {account.missingBodies > 0 && <p>{account.missingBodies} message bodies were unavailable.</p>}
            {account.attachmentsSkipped > 0 && <p>{account.attachmentsSkipped} attachments could not be read or were outside supported limits.</p>}
            {account.truncated && <p>Search limits were reached. Narrow your question to review more relevant results.</p>}
            {account.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
          </li>
        ))}
      </ul>
    </section>
  );
}

function coverageWarnings(exchange: InboxAssistantExchange): string[] {
  const warnings = [...exchange.answer.warnings];
  for (const account of exchange.answer.coverage) {
    if (account.status === 'unavailable') warnings.push(`${account.email} could not be searched.`);
    if (account.missingBodies > 0) warnings.push(`${account.email}: ${account.missingBodies} message bodies were unavailable.`);
    if (account.attachmentsSkipped > 0) warnings.push(`${account.email}: ${account.attachmentsSkipped} attachments were not read.`);
    if (account.truncated) warnings.push(`${account.email}: search limits were reached. Narrow the question for more complete results.`);
  }
  return [...new Set(warnings)];
}

interface WorkInspection {
  approval?: { id: string; itemIds: string[] };
  requestId?: string;
  kind?: 'question' | 'draft' | 'action';
  question: string;
  activities: InboxAssistantActivity[];
  status: 'running' | 'stopping' | 'done' | 'cancelled' | 'error';
  coverage: InboxAssistantAccountCoverage[];
  warnings: string[];
  error?: string;
  /** The saved answer, when the panel shows one: the source of its diagnostics. */
  exchange?: InboxAssistantExchange;
}

interface ChatWork {
  requestId: string;
  chatId: string;
  work: WorkInspection;
  sequence: number;
  stopping: boolean;
  stopFailed: boolean;
  /** A run restored from main-process history has no local promise to await. */
  external?: boolean;
}

function workFromRun(run: InboxAssistantRunRecord): WorkInspection {
  return { requestId: run.requestId, kind: run.kind, question: run.question, activities: run.activities,
    status: run.status === 'failed' ? 'error' : run.status === 'stopped' ? 'cancelled' : run.status === 'completed' ? 'done' : 'running',
    coverage: [], warnings: [], ...(run.error ? { error: run.error } : {}) };
}

/** How work ended, for a panel that was closed meanwhile. */
function endOfWork({ stopping, work }: Pick<ChatWork, 'stopping' | 'work'>): string {
  if (stopping || work.status === 'cancelled') return 'Stopped';
  if (work.status === 'error') return 'Request failed';
  return work.kind === 'draft' ? 'Draft ready' : work.kind === 'action' ? 'Done' : 'Answer ready';
}

function ActivitySidebar({ inspection, accounts, onClose, compact, visible, stopButton }: { inspection: WorkInspection; accounts: InboxAssistantAccount[]; onClose: () => void; compact: boolean; visible: boolean; stopButton?: ReactNode }) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const timelineEnd = useRef<HTMLDivElement>(null);
  const initiallyVisible = useRef(visible);
  useEffect(() => { if (initiallyVisible.current) closeButton.current?.focus(); }, []);
  useEffect(() => {
    if (visible && inspection.status === 'running') timelineEnd.current?.scrollIntoView?.({ block: 'nearest' });
  }, [inspection.status, inspection.activities.length, visible]);
  const status = inspection.status === 'running' ? 'In progress' : inspection.status === 'stopping' ? 'Stopping…' : inspection.status === 'cancelled' ? 'Stopped' : inspection.status === 'error' ? 'Failed' : 'Completed';
  return (
    <aside id="assistant-activity-panel" aria-labelledby="assistant-activity-heading" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }} className={`assistant-surface bottom-0 right-0 top-0 z-40 flex shrink-0 flex-col border-l border-border bg-background shadow-xl ${compact ? 'absolute w-full max-w-sm' : 'fixed w-[min(24rem,100vw)] lg:static lg:z-auto lg:h-full lg:min-h-0 lg:w-72 lg:shadow-none 2xl:w-80'}`}>
      <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
        <h3 id="assistant-activity-heading" className="flex items-center gap-2 text-sm font-semibold"><Activity className="h-4 w-4" />Activity</h3>
        <div className="flex items-center gap-2">{stopButton}<button ref={closeButton} type="button" onClick={onClose} aria-label="Close activity" className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"><X className="h-4 w-4" /></button></div>
      </div>
      <div className="min-h-0 min-w-0 flex-1 space-y-5 overflow-y-auto p-4 [overflow-wrap:anywhere]">
        <div className="space-y-2">
          <p className="whitespace-pre-wrap break-words text-sm font-medium">{inspection.question}</p>
          <p className="flex items-center gap-2 text-xs text-muted-foreground">{inspection.status === 'running' && <Loader2 className="h-3 w-3 animate-spin" />}{status}</p>
        </div>
        {inspection.activities.length > 0 ? (
          <ol aria-label="Work timeline" className="space-y-4">
            {inspection.activities.map((activity, index) => {
              const current = inspection.status === 'running' && index === inspection.activities.length - 1;
              const Icon = activity.status === 'warning' ? AlertCircle : current ? Loader2 : activity.status === 'done' ? Check : Circle;
              const accountEmail = accounts.find(account => account.id === activity.accountId)?.email;
              return (
                <li key={`${activity.requestId}:${activity.sequence}`} className="flex items-start gap-3">
                  <Icon aria-hidden="true" className={`mt-0.5 h-4 w-4 shrink-0 ${current && activity.status !== 'warning' ? 'animate-spin' : ''} ${activity.status === 'warning' ? 'text-amber-600' : 'text-muted-foreground'}`} />
                  <div className="min-w-0 space-y-1">
                    <p className="break-words text-xs font-medium">{activity.message}</p>
                    {activity.detail && <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{activity.detail}</p>}
                    {accountEmail && <p className="break-words text-xs text-muted-foreground">{accountEmail}</p>}
                    {activity.filename && !activity.detail?.includes(activity.filename) && <p className="break-words text-xs text-muted-foreground">{activity.filename}</p>}
                    <time className="block text-[11px] text-muted-foreground">{formatDateTime(activity.at, { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</time>
                  </div>
                </li>
              );
            })}
          </ol>
        ) : <p className="text-xs text-muted-foreground">{inspection.status === 'running' ? 'Preparing the search…' : 'No detailed activity was recorded for this answer.'}</p>}
        <div ref={timelineEnd} />
        {inspection.error && <p className="rounded-lg bg-destructive/5 p-3 text-xs text-destructive">{inspection.error}</p>}
        {inspection.warnings.length > 0 && (
          <section aria-label="Search limitations" className="space-y-2 border-t border-border pt-4">
            <h4 className="flex items-center gap-2 text-xs font-medium"><AlertCircle className="h-3.5 w-3.5 text-amber-600" />Notes and limitations</h4>
            <ul className="list-disc space-y-2 pl-4 text-xs text-muted-foreground">{inspection.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
          </section>
        )}
        <Coverage accounts={inspection.coverage} />
        {inspection.exchange && <AssistantDiagnostics exchange={inspection.exchange} />}
      </div>
    </aside>
  );
}

function SourceCard({ source, onNavigate }: {
  source: InboxAssistantSource;
  onNavigate?: (source: InboxAssistantSource) => void;
}) {
  const Icon = source.kind === 'attachment' ? FileText : Mail;
  return (
    <button
      type="button"
      onClick={() => onNavigate?.(source)}
      disabled={!onNavigate}
      aria-label={`Open source ${source.id}: ${source.filename ?? source.subject}`}
      className="assistant-surface min-w-0 rounded-lg border border-border bg-background p-3 text-left transition-colors hover:bg-accent disabled:cursor-default disabled:hover:bg-background"
    >
      <span className="flex items-center gap-2 text-sm font-medium">
        <span className="flex h-6 min-w-6 shrink-0 items-center justify-center rounded-md bg-primary/10 px-1 text-xs text-primary">{source.id}</span>
        <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="truncate">{source.filename ?? source.subject ?? '(No subject)'}</span>
      </span>
      {source.filename && <span className="mt-2 block truncate text-xs font-medium">{source.subject || '(No subject)'}</span>}
      <span className="mt-2 block break-words text-xs text-muted-foreground">{source.accountEmail} · {source.folder || (source.sent ? 'Sent' : 'Mail')} · {formatDate(source.date * 1000)}</span>
      <span className="mt-1 block truncate text-xs text-muted-foreground">{source.sent ? `To: ${source.to.join(', ')}` : `From: ${source.from}`}</span>
      {source.location && <span className="mt-1 block text-xs text-muted-foreground">{source.location}</span>}
      {source.excerpt && <span className="mt-2 line-clamp-3 block whitespace-pre-wrap break-words text-xs text-muted-foreground">{source.excerpt}</span>}
    </button>
  );
}

function AnswerText({ text, sources, onNavigate }: {
  text: string;
  sources: InboxAssistantSource[];
  onNavigate?: (source: InboxAssistantSource) => void;
}) {
  return <>{text.split(/(\[S\d+\])/g).map((part, index) => {
    const source = /^\[S\d+\]$/.test(part) ? sources.find(item => `[${item.id}]` === part) : undefined;
    return source && onNavigate
      ? <button key={index} type="button" onClick={() => onNavigate(source)} aria-label={`Open citation ${source.id}`} className="mx-0.5 rounded bg-primary/10 px-1 text-xs font-medium text-primary hover:bg-primary/20">{part}</button>
      : <span key={index}>{part}</span>;
  })}</>;
}

interface UserMessageProps {
  question: string;
  date?: number;
  onEdit?: () => void;
  editValue?: string;
  onEditChange?: (value: string) => void;
  onCancelEdit?: () => void;
  onSaveEdit?: () => void;
  disabled?: boolean;
  visible?: boolean;
}

function UserMessage({ question, date, onEdit, editValue, onEditChange, onCancelEdit, onSaveEdit, disabled, visible = true }: UserMessageProps) {
  if (editValue !== undefined) return <form aria-label={`Edit question: ${question}`} onSubmit={event => { event.preventDefault(); onSaveEdit?.(); }} className="assistant-surface ml-auto w-full max-w-3xl space-y-3 rounded-2xl border border-border bg-muted/30 p-4">
    <label className="sr-only" htmlFor="assistant-edit-question">Edit question</label>
    <textarea autoFocus={visible} id="assistant-edit-question" aria-label="Edit question" value={editValue} onChange={event => onEditChange?.(event.target.value)} disabled={disabled} maxLength={4000} rows={3} className="max-h-60 min-h-24 w-full resize-y rounded-lg border border-border bg-background p-3 text-sm outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-50" />
    <p className="text-xs text-muted-foreground">This question and its later answers will be removed so you can send an edited question. You can restore the previous conversation. Mail changes already made will remain.</p>
    <div className="flex justify-end gap-2"><button type="button" disabled={disabled} onClick={onCancelEdit} className="rounded-lg px-3 py-2 text-xs hover:bg-accent disabled:opacity-50">Cancel edit</button><button type="submit" disabled={disabled || !editValue.trim()} className="assistant-primary-action rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground disabled:opacity-50">{disabled ? 'Rewinding…' : 'Save and rewind'}</button></div>
  </form>;
  return <div className="group flex items-start justify-end gap-1"><div className="assistant-user-message max-w-[90%] rounded-2xl rounded-tr-sm bg-primary/10 px-4 py-3">
    <p className="whitespace-pre-wrap break-words text-sm leading-6">{question}</p>
    {date && <p className="mt-1 text-right text-[11px] text-muted-foreground">{formatDate(date)}</p>}
  </div>{onEdit && <button type="button" onClick={onEdit} disabled={disabled} aria-label={`Edit question: ${question}`} title="Edit question" className="shrink-0 rounded-lg p-2 text-muted-foreground opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 disabled:opacity-30 md:opacity-0 md:group-hover:opacity-100"><Pencil className="h-3.5 w-3.5" /></button>}</div>;
}

/** An earlier card the agent undid or asked to undo, found among the chat's loaded exchanges (absent: no longer there). */
interface UndoTarget {
  request: InboxAgentUndoRequest;
  owner?: InboxAssistantExchange;
  changeSet?: InboxAgentChangeSet;
  settingChange?: InboxAgentSettingChange;
}

function undoTargets(exchange: InboxAssistantExchange, exchanges: InboxAssistantExchange[]): UndoTarget[] {
  return (exchange.undoRequests ?? []).map(request => {
    const owner = exchanges.find(item => item.id === request.exchangeId);
    const changeSet = request.kind === 'change_set' ? owner?.changeSets?.find(set => set.id === request.id) : undefined;
    if (owner && changeSet) return { request, owner, changeSet };
    const settingChange = request.kind === 'setting' ? owner?.settingChanges?.find(change => change.id === request.id) : undefined;
    return owner && settingChange ? { request, owner, settingChange } : { request };
  });
}

function Answer({ exchange, onNavigateToSource, onViewActivity, activityExpanded, actionBusy, approval, onChangeSet, onSettingChange, userMessage, compact, undo = [] }: {
  exchange: InboxAssistantExchange;
  onNavigateToSource?: InboxAssistantProps['onNavigateToSource'];
  onViewActivity: (exchangeId: string, trigger: HTMLButtonElement) => void;
  activityExpanded: boolean;
  actionBusy: boolean;
  approval?: WorkInspection['approval'];
  /** `owner`: the exchange whose card it is, when not this one (an undo request's earlier card). */
  onChangeSet: (changeSet: InboxAgentChangeSet, decision: 'approve' | 'cancel' | 'undo', itemIds?: string[], owner?: InboxAssistantExchange) => void;
  onSettingChange: (change: InboxAgentSettingChange, decision: 'approve' | 'cancel' | 'undo', includeExisting?: boolean, owner?: InboxAssistantExchange) => void;
  userMessage: Omit<UserMessageProps, 'question' | 'date'>;
  compact: boolean;
  /** Earlier cards the agent undid or asked to undo in this exchange, shown with only their Undo. */
  undo?: UndoTarget[];
}) {
  const [batchExpanded, setBatchExpanded] = useState(false);
  const relatedSources = exchange.answer.sourceStatus === 'related' || (!exchange.answer.sourceStatus
    && exchange.answer.text.startsWith('I found related mail, but could not verify an answer'));
  const missingBodies = exchange.answer.coverage.reduce((sum, account) => sum + account.missingBodies, 0);
  const skippedAttachments = exchange.answer.coverage.reduce((sum, account) => sum + account.attachmentsSkipped, 0);
  const unavailableAccounts = exchange.answer.coverage.filter(account => account.status === 'unavailable').length;
  const searchLimited = exchange.answer.coverage.some(account => account.truncated);
  const omittedStatements = exchange.answer.warnings.some(warning => warning.includes('AI statements were omitted'));
  const failureMessage = exchange.status === 'failed'
    ? exchange.error?.trim() || exchange.answer.text.trim() || 'Request failed. Your question and activity have been saved.' : null;
  // A review saved by the retired unread review: its text stays, its actions went with it.
  // Whatever the AI's text says about it ("Done, I added the label"), a card that waits did nothing yet.
  const waits = waitingApproval([...(exchange.changeSets ?? []), ...(exchange.settingChanges ?? [])], Date.now());
  const hasCards = !!(exchange.changeSets?.length || exchange.settingChanges?.length || undo.length);
  const reviewCard = exchange.review && <p role="note" className="assistant-review-notice text-xs leading-5 text-muted-foreground">Made by an earlier version of Inbox Agent. Its buttons are no longer available: ask again to review your mail.</p>;
  if (exchange.reviewBatch && exchange.review) return <article aria-label={`Automatic review batch ${exchange.reviewBatch.number}`} className="assistant-surface rounded-xl border border-border">
    <button type="button" aria-expanded={batchExpanded} onClick={() => setBatchExpanded(value => !value)} className="flex w-full flex-wrap items-center justify-between gap-2 rounded-xl p-3 text-left text-xs hover:bg-accent">
      <span className="flex items-center gap-2 font-medium"><Check className="h-3.5 w-3.5 text-muted-foreground" />Batch {exchange.reviewBatch.number} · {exchange.review.items.length} conversations reviewed</span>
      <span className="flex items-center gap-2 text-muted-foreground">{exchange.reviewResult ? `${exchange.reviewResult.appliedCount} updated${exchange.reviewResult.queuedCount ? ` · ${exchange.reviewResult.queuedCount} queued` : ''}${exchange.reviewResult.failedCount || exchange.reviewResult.skippedCount ? ' · Check receipts' : ''}` : 'Kept unread'}<ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 ${batchExpanded ? 'rotate-180' : ''}`} /></span>
    </button>
    {batchExpanded && <div className="p-2 pt-0">{reviewCard}</div>}
  </article>;
  return (
    <article className="space-y-5" aria-label={`Answer to ${exchange.question}`}>
      <UserMessage question={exchange.question} date={exchange.createdAt} {...userMessage} />
      <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className="flex items-center gap-2 font-medium text-foreground"><Bot className="h-4 w-4 text-primary" />Inbox Agent</span>
            <button type="button" onClick={event => onViewActivity(exchange.id, event.currentTarget)} aria-label={`View activity for ${exchange.question}`} aria-expanded={activityExpanded} aria-controls="assistant-activity-panel" className="flex items-center gap-1 rounded px-1 py-0.5 hover:bg-accent hover:text-foreground"><Activity className="h-3 w-3" />View activity</button>
          </div>
      {/* Mail and model output are untrusted text. Never interpret HTML here. */}
      {(!failureMessage || (exchange.answer.text.trim() && exchange.answer.text.trim() !== failureMessage)) && <div className={`whitespace-pre-wrap break-words text-sm ${compact ? 'leading-6' : 'leading-7'}`}><AnswerText text={exchange.answer.text} sources={exchange.answer.sources} onNavigate={onNavigateToSource} /></div>}
      {waits && <p className="text-xs font-medium">What waits for your approval below has not changed anything yet.</p>}
      {/* What the AI claims ("Ich habe die Mail gesendet") is checked in English only; what the app did holds in every language. */}
      {!failureMessage && exchange.answer.unsourced && <p className="text-xs text-muted-foreground">{hasCards
        ? 'The text above is the AI\u2019s own. The cards below show what was really done.'
        : 'Not from your mail: the AI wrote this without a source. Nothing in your mail was changed or sent with it.'}</p>}
      {failureMessage && <p role="alert" className={`whitespace-pre-wrap break-words rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm ${compact ? 'leading-6' : 'leading-7'}`}>{failureMessage}</p>}
      {(relatedSources || missingBodies > 0 || skippedAttachments > 0 || unavailableAccounts > 0 || searchLimited || omittedStatements) && <div role="status" aria-label="Answer reading status" className="rounded-xl border border-border bg-muted/30 px-3 py-2 text-xs leading-5 text-muted-foreground">
        {relatedSources && <p className="font-medium text-foreground">Needs verification</p>}
        {unavailableAccounts > 0 && <p>{unavailableAccounts} selected {unavailableAccounts === 1 ? 'account could' : 'accounts could'} not be searched.</p>}
        {searchLimited && <p>More matching emails may remain beyond the search limit.</p>}
        {missingBodies > 0 && <p>{missingBodies} {missingBodies === 1 ? 'email body was' : 'email bodies were'} unavailable.</p>}
        {skippedAttachments > 0 && <p>{skippedAttachments} {skippedAttachments === 1 ? 'attachment was' : 'attachments were'} not read.</p>}
        {omittedStatements && <p>Statements that could not be verified were left out.</p>}
        <button type="button" onClick={event => onViewActivity(exchange.id, event.currentTarget)} className="font-medium text-primary hover:underline">View reading details</button>
      </div>}
      {exchange.status && exchange.status !== 'completed' && exchange.status !== 'failed' && <p className="text-xs text-muted-foreground">{exchange.status === 'stopped' ? 'Stopped. Your question and activity have been saved.' : 'In progress…'}</p>}
      {!!exchange.usage?.calls.length && <AssistantUsage usage={exchange.usage} compact={compact} />}
      {reviewCard}
      {exchange.changeSets?.map(changeSet => <AssistantChangeSetCard key={changeSet.id} changeSet={changeSet} processingIds={approval?.id === changeSet.id ? approval.itemIds : undefined} busy={actionBusy} onDecision={(decision, itemIds) => onChangeSet(changeSet, decision, itemIds)} onOpen={source => onNavigateToSource?.(source)} />)}
      {exchange.settingChanges?.map(change => <AssistantSettingChangeCard key={change.id} change={change} busy={actionBusy} onDecision={(decision, includeExisting) => onSettingChange(change, decision, includeExisting)} />)}
      {/* The user's Undo here is the earlier card's own, sent for the exchange that card belongs to. */}
      {undo.map(({ request, owner, changeSet, settingChange }) => changeSet && owner
        ? <AssistantChangeSetCard key={`undo-${request.id}`} changeSet={changeSet} busy={actionBusy} undoOnly={request.outcome} onDecision={decision => onChangeSet(changeSet, decision, undefined, owner)} onOpen={source => onNavigateToSource?.(source)} />
        : settingChange && owner
          ? <AssistantSettingChangeCard key={`undo-${request.id}`} change={settingChange} busy={actionBusy} undoOnly={request.outcome} onDecision={decision => onSettingChange(settingChange, decision, undefined, owner)} />
          : <p key={`undo-${request.id}`} role="note" className="assistant-review-notice text-xs leading-5 text-muted-foreground">{request.summary}: this can no longer be undone from here.</p>)}
      {exchange.answer.sources.length > 0 && (
        <details aria-label={relatedSources ? 'Related emails' : 'Answer sources'} className="assistant-surface rounded-lg border border-border p-3">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground">{relatedSources ? 'Related emails to inspect' : 'Sources'} · {exchange.answer.sources.length}</summary>
          <div className={`mt-3 grid grid-cols-1 gap-3 ${compact ? '' : '2xl:grid-cols-2'}`}>
            {exchange.answer.sources.map(source => <SourceCard key={`${source.accountId}:${source.id}`} source={source} onNavigate={onNavigateToSource} />)}
          </div>
        </details>
      )}
      </div>
    </article>
  );
}

/** Whether an answer changed mail: a change the agent applied (or saved to sync), or an earlier one it undid. */
function changedMail(exchange: InboxAssistantExchange | undefined): boolean {
  return !!exchange && (!!exchange.changeSets?.some(set => set.items.some(item => item.status === 'applied' || item.status === 'queued'))
    || !!exchange.undoRequests?.some(request => request.outcome === 'undone'));
}

function chatSummary(chat: InboxAssistantChat): InboxAssistantChatSummary {
  const { exchanges: _exchanges, runs: _runs, usage: _usage, ...summary } = chat;
  return summary;
}

function updateSummary(chats: InboxAssistantChatSummary[], summary: InboxAssistantChatSummary): InboxAssistantChatSummary[] {
  return [...chats.filter(chat => chat.id !== summary.id), summary].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Preserve a completion racing navigation, while preferring newer saved usage/receipts. */
function mergeChatExchanges(saved: InboxAssistantExchange[], cached?: Map<string, InboxAssistantExchange>): InboxAssistantExchange[] {
  const merged = new Map(saved.map(exchange => [exchange.id, exchange]));
  for (const exchange of cached?.values() ?? []) {
    const current = merged.get(exchange.id);
    if (!current || (exchange.updatedAt ?? exchange.createdAt) > (current.updatedAt ?? current.createdAt)
      || (exchange.requestId === current.requestId && exchange.status === 'completed' && (current.status === 'pending' || current.status === 'running'))) merged.set(exchange.id, exchange);
  }
  return [...merged.values()].sort((a, b) => a.createdAt - b.createdAt);
}

export function InboxAssistant({ onNavigateToSource, onReplyToSource, sourcePane, onCloseSourcePane, onOpenDraft, defaultDraftAccountId, onMailChanged, onOpenCalendarEvent, initialView, compact = false, visible = true, reveal, accountKey, onStateChange }: InboxAssistantProps) {
  // A saved split layout can mount the assistant compact before its section is
  // opened. Presentation size must not make that first visit restore a chat.
  const [view, setView] = useState<'overview' | 'conversation'>(() => initialView ?? 'overview');
  const [accounts, setAccounts] = useState<InboxAssistantAccount[]>([]);
  const [overviewAccountIds, setOverviewAccountIds] = useState<string[]>([]);
  const [chats, setChats] = useState<InboxAssistantChatSummary[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [activeChat, setActiveChat] = useState<InboxAssistantChat | null>(null);
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([]);
  const [exchanges, setExchanges] = useState<InboxAssistantExchange[]>([]);
  const [question, setQuestion] = useState('');
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [chatLoading, setChatLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [errorState, setErrorState] = useState<{ message: string; requestId?: string } | null>(null);
  const error = errorState?.message ?? null;
  const setError = (message: string | null, requestId?: string) => setErrorState(message === null ? null : { message, requestId });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [accountPickerOpen, setAccountPickerOpen] = useState(false);
  const [chatListOpen, setChatListOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameSaving, setRenameSaving] = useState(false);
  const [pendingChatIds, setPendingChatIds] = useState<ReadonlySet<string>>(new Set());
  const [pendingApproval, setPendingApproval] = useState<{ id: string; chatId: string; title: string } | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [chatListError, setChatListError] = useState<string | null>(null);
  const [draftFormOpen, setDraftFormOpen] = useState(false);
  const [draftAccountId, setDraftAccountId] = useState('');
  const [draftInstructions, setDraftInstructions] = useState('');
  const [draftMeeting, setDraftMeeting] = useState<LocalCalendarAvailabilityRequest>();
  const [draftCreating, setDraftCreating] = useState(false);
  const [actionCreating, setActionCreating] = useState(false);
  const [stoppingRequestId, setStoppingRequestId] = useState<string | null>(null);
  const [stopFailed, setStopFailed] = useState(false);
  const [editingExchangeId, setEditingExchangeId] = useState<string | null>(null);
  const [editQuestion, setEditQuestion] = useState('');
  const [rewinding, setRewinding] = useState(false);
  const [modeSaving, setModeSaving] = useState(false);
  const [liveWork, setLiveWork] = useState<WorkInspection | null>(null);
  const [activityOpen, setActivityOpen] = useState(false);
  const [activitySelection, setActivitySelection] = useState('live');
  const generation = useRef(0);
  const viewRef = useRef(view);
  const metadataGeneration = useRef(0);
  const modeGeneration = useRef(0);
  const mounted = useRef(false);
  const visibleRef = useRef(visible);
  const stateListener = useRef(onStateChange);
  const activeChatRef = useRef<string | null>(null);
  const request = useRef<string | null>(null);
  const requestChatId = useRef<string | null>(null);
  const cancelledRequests = useRef(new Set<string>());
  const cancelPending = useRef(new Set<string>());
  const settledRequests = useRef(new Set<string>());
  const chatRevisions = useRef(new Map<string, number>());
  const activitySequence = useRef(0);
  const liveActivities = useRef<InboxAssistantActivity[]>([]);
  const drafts = useRef(new Map<string, { question: string; accountIds: string[] }>());
  const composerRevisions = useRef(new Map<string, number>());
  const submittedQuestions = useRef(new Map<string, { requestId: string; question: string; revision: number; chatRevision: number }>());
  const activityTrigger = useRef<HTMLButtonElement | null>(null);
  const questionInput = useRef<HTMLTextAreaElement>(null);
  const accountPicker = useRef<HTMLDivElement>(null);
  const focusQuestionWhenReady = useRef(false);
  const messages = useRef<HTMLDivElement>(null);
  const pendingChatMutations = useRef(new Set<string>());
  const pendingDeletion = useRef(false);
  const chatWork = useRef(new Map<string, ChatWork>());
  const mailChangeListener = useRef(onMailChanged);
  const completedExchanges = useRef(new Map<string, Map<string, InboxAssistantExchange>>());
  const [workRevision, setWorkRevision] = useState(0);
  const [lastEnd, setLastEnd] = useState<string | null>(null);
  useEffect(() => { visibleRef.current = visible; stateListener.current = onStateChange; }, [visible, onStateChange]);
  useEffect(() => { mailChangeListener.current = onMailChanged; }, [onMailChanged]);
  useEffect(() => {
    if (!accountPickerOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (!accountPicker.current?.contains(event.target as Node)) setAccountPickerOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [accountPickerOpen]);

  const showWork = useCallback((run?: ChatWork) => {
    request.current = run?.requestId ?? null;
    requestChatId.current = run?.chatId ?? null;
    activitySequence.current = run?.sequence ?? 0;
    liveActivities.current = run?.work.activities ?? [];
    setLiveWork(run?.work ?? null);
    setPendingQuestion(run && !run.stopping && run.work.kind === 'question' ? run.work.question : null);
    setDraftCreating(!!run && !run.stopping && run.work.kind === 'draft');
    setActionCreating(!!run && !run.stopping && run.work.kind === 'action');
    setStoppingRequestId(run?.stopping ? run.requestId : null);
    setStopFailed(run?.stopFailed ?? false);
  }, []);

  const acknowledgeQuestion = useCallback((chatId: string, requestId: string) => {
    const submitted = submittedQuestions.current.get(chatId);
    if (!mounted.current || !submitted || submitted.requestId !== requestId) return;
    submittedQuestions.current.delete(chatId);
    if ((composerRevisions.current.get(chatId) ?? 0) !== submitted.revision
      || (chatRevisions.current.get(chatId) ?? 0) !== submitted.chatRevision) return;
    const draft = drafts.current.get(chatId);
    if (draft?.question === submitted.question) drafts.current.set(chatId, { ...draft, question: '' });
    if (activeChatRef.current === chatId) setQuestion(current => current === submitted.question ? '' : current);
  }, []);

  const acknowledgeSavedQuestions = useCallback((chat: InboxAssistantChat) => {
    for (const exchange of chat.exchanges) {
      if (exchange.requestId) acknowledgeQuestion(chat.id, exchange.requestId);
    }
  }, [acknowledgeQuestion]);

  const restoreExternalRuns = useCallback((summaries: InboxAssistantChatSummary[]) => {
    let changed = false;
    for (const chat of summaries) {
      if (!chat.activeRun || chatWork.current.has(chat.id)) continue;
      chatWork.current.set(chat.id, { requestId: chat.activeRun.requestId, chatId: chat.id, work: workFromRun(chat.activeRun),
        sequence: chat.activeRun.activities.at(-1)?.sequence ?? 0, stopping: false, stopFailed: false, external: true });
      changed = true;
    }
    if (changed) setWorkRevision(value => value + 1);
  }, []);

  const applyChat = useCallback((chat: InboxAssistantChat, knownAccounts: InboxAssistantAccount[]) => {
    activeChatRef.current = chat.id;
    setActiveChatId(chat.id);
    setActiveChat(chat);
    const cached = completedExchanges.current.get(chat.id);
    setExchanges(mergeChatExchanges(chat.exchanges, cached));
    setChats(current => updateSummary(current, chatSummary(chat)));
    let run = chatWork.current.get(chat.id);
    const alreadyCompleted = chat.activeRun && [...(cached?.values() ?? [])].some(exchange => exchange.requestId === chat.activeRun!.requestId && exchange.status === 'completed');
    if (!run && chat.activeRun && !alreadyCompleted) {
      run = { requestId: chat.activeRun.requestId, chatId: chat.id, work: workFromRun(chat.activeRun),
        sequence: chat.activeRun.activities.at(-1)?.sequence ?? 0, stopping: false, stopFailed: false, external: true };
      chatWork.current.set(chat.id, run);
      setWorkRevision(value => value + 1);
    }
    showWork(run);
    acknowledgeSavedQuestions(chat);
    const draft = drafts.current.get(chat.id);
    const last = chat.exchanges[chat.exchanges.length - 1];
    const knownIds = new Set(knownAccounts.map(account => account.id));
    setQuestion(draft?.question ?? '');
    setSelectedAccountIds((draft?.accountIds ?? last?.accountIds ?? knownAccounts.map(account => account.id)).filter(id => knownIds.has(id)));
  }, [acknowledgeSavedQuestions, showWork]);

  const accountsRef = useRef(accounts);
  useEffect(() => { accountsRef.current = accounts; }, [accounts]);
  /** Take over the accounts as they are now. Whoever searched all of them searches all of them still. */
  const keepAccounts = useCallback((now: InboxAssistantAccount[]) => {
    const before = accountsRef.current.map(account => account.id);
    const next = now.map(account => account.id);
    const follow = (chosen: string[]) => next.filter(id => chosen.includes(id) || before.every(known => chosen.includes(known)));
    accountsRef.current = now;
    setAccounts(now);
    setOverviewAccountIds(follow);
    setSelectedAccountIds(follow);
    for (const [chatId, draft] of drafts.current) drafts.current.set(chatId, { ...draft, accountIds: follow(draft.accountIds) });
  }, []);

  const load = useCallback(async () => {
    const version = ++generation.current;
    setLoading(true);
    setLoadError(null);
    try {
      const api = window.electronAPI?.inboxAssistant;
      if (!api) throw new Error('Inbox Assistant is unavailable. Restart the app after updating.');
      const [accountResult, listResult] = await Promise.all([api.accounts(), api.chats()]);
      if (version !== generation.current) return;
      if (!accountResult.success) throw new Error(accountResult.error);
      if (!listResult.success) throw new Error(listResult.error);
      keepAccounts(accountResult.data);
      setChats(listResult.data.chats);
      restoreExternalRuns(listResult.data.chats);
      const targetId = listResult.data.chats.some(chat => chat.id === listResult.data.activeChatId)
        ? listResult.data.activeChatId : listResult.data.chats[0]?.id;
      activeChatRef.current = targetId ?? null;
      setActiveChatId(targetId ?? null);
      const chatResult = targetId ? await api.chat(targetId) : await api.createChat();
      if (version !== generation.current) return;
      if (!chatResult.success) throw new Error(chatResult.error);
      applyChat(chatResult.data, accountResult.data);
    } catch (cause) {
      if (version === generation.current) setLoadError(cause instanceof Error ? cause.message : 'Could not load Inbox Assistant.');
    } finally {
      if (version === generation.current) setLoading(false);
    }
  }, [applyChat, keepAccounts, restoreExternalRuns]);

  useEffect(() => {
    mounted.current = true;
    void load();
    const unsubscribe = window.electronAPI?.inboxAssistant?.onActivity?.(activity => {
      const run = [...chatWork.current.values()].find(value => value.requestId === activity.requestId);
      if (!run || cancelledRequests.current.has(activity.requestId)
        || (activity.chatId !== undefined && activity.chatId !== run.chatId)
        || !Number.isInteger(activity.sequence) || activity.sequence <= run.sequence) return;
      run.sequence = activity.sequence;
      // Main persists each activity and its question before sending this event.
      acknowledgeQuestion(run.chatId, run.requestId);
      run.work = { ...run.work, activities: [...run.work.activities, activity].slice(-400) };
      if (activeChatRef.current === run.chatId) showWork(run);
    });
    return () => {
      mounted.current = false;
      // The counter deliberately invalidates every outstanding request on unmount.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      generation.current++;
      unsubscribe?.();
      // Main-process runs belong to their chat and survive renderer navigation.
    };
  }, [acknowledgeQuestion, load, showWork]);

  // An account added or removed while the app runs. When it cannot be read, what is known stays.
  const refreshAccounts = useEffectEvent(async () => {
    if (loading || loadError) return; // the first reading brings them, or Try again does
    const result = await window.electronAPI.inboxAssistant.accounts().catch(() => null);
    if (!mounted.current || !result?.success) return;
    if (JSON.stringify(result.data) !== JSON.stringify(accountsRef.current)) keepAccounts(result.data);
  });
  useEffect(() => { if (visible) void refreshAccounts(); }, [visible, accountKey]);

  const followsEnd = useRef(true);
  const leaveEnd = () => { followsEnd.current = false; };
  useEffect(() => { if (sourcePane) setActivityOpen(false); }, [sourcePane]);
  useEffect(() => {
    if (visible && !rewinding && !creating && activeChatId && focusQuestionWhenReady.current) {
      focusQuestionWhenReady.current = false;
      if (visibleRef.current) questionInput.current?.focus();
    }
  }, [rewinding, visible, creating, activeChatId]);
  useEffect(() => {
    if (!visible || !messages.current) return;
    followsEnd.current = true;
    messages.current.scrollTop = messages.current.scrollHeight;
  }, [activeChatId, chatLoading, exchanges.length, pendingQuestion, compact, visible]);
  // The end stays in view until the user scrolls or clicks in the messages: a new card gets
  // its full height, and the bars around the messages come and go, after the answer is there,
  // which left Approve behind the question box.
  useEffect(() => {
    if (!visible || !messages.current || typeof ResizeObserver === 'undefined') return;
    const pane = messages.current;
    const observer = new ResizeObserver(() => {
      if (followsEnd.current && visibleRef.current) pane.scrollTop = pane.scrollHeight;
    });
    observer.observe(pane);
    if (pane.firstElementChild) observer.observe(pane.firstElementChild);
    return () => observer.disconnect();
  }, [visible, view]);

  const overview = view === 'overview';
  const saveDraft = () => {
    if (activeChatId && !chatLoading) drafts.current.set(activeChatId, { question, accountIds: [...selectedAccountIds] });
  };
  const changeQuestion = (text: string) => {
    const chatId = activeChatRef.current;
    if (chatId) composerRevisions.current.set(chatId, (composerRevisions.current.get(chatId) ?? 0) + 1);
    setQuestion(text);
  };
  const startWork = (chatId: string, requestId: string, work: WorkInspection) => {
    const run: ChatWork = { chatId, requestId, work: { ...work, requestId }, sequence: 0, stopping: false, stopFailed: false };
    chatWork.current.set(chatId, run);
    setLastEnd(null);
    setWorkRevision(value => value + 1);
    if (activeChatRef.current === chatId) showWork(run);
    return run;
  };
  const cacheExchange = (chatId: string, exchange: InboxAssistantExchange, revision: number) => {
    if (!mounted.current || (chatRevisions.current.get(chatId) ?? 0) !== revision) return;
    const acknowledged = { ...exchange, updatedAt: exchange.updatedAt ?? Date.now() };
    const cached = completedExchanges.current.get(chatId) ?? new Map<string, InboxAssistantExchange>();
    cached.set(exchange.id, acknowledged);
    completedExchanges.current.set(chatId, cached);
    // Whatever waited there may just have been decided; the list, read again next, says what still does.
    setChats(current => current.map(chat => chat.id === chatId && chat.waitingApproval ? { ...chat, waitingApproval: undefined } : chat));
    if (activeChatRef.current === chatId) setExchanges(current => [...current.filter(item => item.id !== acknowledged.id), acknowledged].sort((a, b) => a.createdAt - b.createdAt));
  };
  const isVisibleRequest = (chatId: string, requestId: string) => mounted.current && activeChatRef.current === chatId && request.current === requestId;
  const releaseRequest = (requestId: string) => {
    const run = [...chatWork.current.values()].find(value => value.requestId === requestId);
    if (run) chatWork.current.delete(run.chatId);
    if (run && mounted.current) setLastEnd(endOfWork(run));
    if (mounted.current) setWorkRevision(value => value + 1);
    if (request.current !== requestId) return;
    request.current = null;
    requestChatId.current = null;
    if (!mounted.current) return;
    setStoppingRequestId(null);
    setStopFailed(false);
    setPendingQuestion(null);
    setDraftCreating(false);
    setActionCreating(false);
    setLiveWork(current => current?.status === 'stopping' ? { ...current, status: 'cancelled' } : current);
  };
  const finishRequest = (requestId: string) => {
    settledRequests.current.add(requestId);
    if (!cancelPending.current.has(requestId)) releaseRequest(requestId);
  };
  const stop = () => {
    const requestId = request.current;
    if (!requestId) return;
    const originChatId = requestChatId.current;
    const run = originChatId ? chatWork.current.get(originChatId) : undefined;
    cancelledRequests.current.add(requestId);
    setPendingQuestion(null);
    setDraftCreating(false);
    setActionCreating(false);
    setStoppingRequestId(requestId);
    setLiveWork(current => current ? { ...current, status: 'stopping' } : current);
    if (run) { run.stopping = true; run.stopFailed = false; run.work = { ...run.work, status: 'stopping' }; }
    if (cancelPending.current.has(requestId)) return;
    cancelPending.current.add(requestId);
    setStopFailed(false);
    if (activeChatRef.current === originChatId) setError(null);
    void window.electronAPI.inboxAssistant.cancel(requestId).then(result => {
      if (!result.success) throw new Error(result.error);
      if (result.data.requestId !== requestId) throw new Error('The stop acknowledgement belongs to a different request.');
      releaseRequest(requestId);
      if (originChatId) void refreshSelectedChat(originChatId);
    }).catch(cause => {
      if (!mounted.current) return;
      if (settledRequests.current.has(requestId)) { releaseRequest(requestId); return; }
      if (run) { run.stopFailed = true; if (activeChatRef.current === originChatId) showWork(run); }
      if (activeChatRef.current === originChatId) setError(cause instanceof Error ? cause.message : 'Could not confirm the request stopped. Try Stop again.');
    }).finally(() => cancelPending.current.delete(requestId));
  };
  const resetChatView = () => {
    modeGeneration.current++;
    setModeSaving(false);
    setExchanges([]);
    setActiveChat(null);
    setQuestion('');
    setSelectedAccountIds(accounts.map(account => account.id));
    setLiveWork(null);
    setActivityOpen(false);
    setActivitySelection('live');
    setError(null);
    setChatError(null);
    setLoadError(null);
    setRenaming(false);
    setRenameSaving(false);
    setDraftFormOpen(false);
    setDraftInstructions('');
    setDraftMeeting(undefined);
    setEditingExchangeId(null);
    setEditQuestion('');
    setRewinding(false);
    setAccountPickerOpen(false);
    setChatListOpen(false);
    liveActivities.current = [];
    onCloseSourcePane?.();
  };

  const selectChat = async (chatId: string, retry = false) => {
    viewRef.current = 'conversation';
    setView('conversation');
    if (!retry && activeChatRef.current === chatId) { setChatListOpen(false); return; }
    saveDraft();
    const version = ++generation.current;
    activeChatRef.current = chatId;
    setActiveChatId(chatId);
    resetChatView();
    showWork();
    setCreating(false);
    setLoading(false);
    setChatLoading(true);
    try {
      const result = await window.electronAPI.inboxAssistant.chat(chatId);
      if (version !== generation.current) return;
      if (!result.success) throw new Error(result.error);
      applyChat(result.data, accounts);
    } catch (cause) {
      if (version === generation.current) setChatError(cause instanceof Error ? cause.message : 'Could not load this conversation.');
    } finally {
      if (version === generation.current) setChatLoading(false);
    }
  };

  const [cardToShow, setCardToShow] = useState<string | null>(null);
  const showAsked = useEffectEvent(async ({ chatId, cardId }: AssistantReveal) => {
    if (!chatId) return;
    await selectChat(chatId);
    if (activeChatRef.current === chatId) setCardToShow(cardId);
  });
  useEffect(() => { if (reveal) void showAsked(reveal); }, [reveal]);
  // After the effect that goes to the end of a chat, which this takes back.
  useEffect(() => {
    if (!cardToShow || !visible || chatLoading || overview) return;
    const card = [...messages.current?.querySelectorAll('[data-approval-card]') ?? []].find(shown => shown.getAttribute('data-approval-card') === cardToShow);
    if (card) { followsEnd.current = false; card.scrollIntoView?.({ block: 'start' }); }
    setCardToShow(null);
  }, [cardToShow, visible, chatLoading, overview, exchanges]);

  const newChat = async (seed?: { question: string; accountIds: string[] }) => {
    if (loading || creating) return;
    // The accounts chosen where the user is now: a new chat does not quietly search the others again.
    const chosen = viewRef.current === 'overview' ? overviewAccountIds : selectedAccountIds;
    const selectedScope = seed?.accountIds ?? (chosen.length ? chosen : undefined);
    viewRef.current = 'conversation';
    setView('conversation');
    saveDraft();
    const version = ++generation.current;
    metadataGeneration.current++;
    activeChatRef.current = null;
    setActiveChatId(null);
    resetChatView();
    showWork();
    setCreating(true);
    setChatLoading(true);
    try {
      const result = await window.electronAPI.inboxAssistant.createChat();
      if (version !== generation.current) return;
      if (!result.success) throw new Error(result.error);
      if (selectedScope) drafts.current.set(result.data.id, { question: seed?.question ?? '', accountIds: [...selectedScope] });
      applyChat(result.data, accounts);
      // The composer is still disabled (no active chat rendered yet), and
      // focus() on a disabled control does nothing: focus once it is ready.
      focusQuestionWhenReady.current = true;
    } catch (cause) {
      if (version === generation.current) setChatError(cause instanceof Error ? cause.message : 'Could not create a conversation.');
    } finally {
      if (version === generation.current) { setCreating(false); setChatLoading(false); }
    }
  };

  const showOverview = () => {
    saveDraft();
    viewRef.current = 'overview';
    setView('overview');
    setChatListOpen(false);
    setActivityOpen(false);
    setDraftFormOpen(false);
    onCloseSourcePane?.();
  };

  const refreshSummaries = async () => {
    const version = ++metadataGeneration.current;
    try {
      const result = await window.electronAPI.inboxAssistant.chats();
      if (mounted.current && version === metadataGeneration.current && result.success) {
        setChats(result.data.chats);
        restoreExternalRuns(result.data.chats);
      }
    } catch { /* The active answer remains usable if the summary refresh fails. */ }
  };

  const refreshSelectedChat = async (chatId: string) => {
    if (!mounted.current || activeChatRef.current !== chatId) return;
    const revision = chatRevisions.current.get(chatId) ?? 0;
    try {
      const result = await window.electronAPI.inboxAssistant.chat(chatId);
      if (!mounted.current || activeChatRef.current !== chatId || (chatRevisions.current.get(chatId) ?? 0) !== revision || !result.success) return;
      acknowledgeSavedQuestions(result.data);
      setActiveChat(result.data);
      setExchanges(mergeChatExchanges(result.data.exchanges, completedExchanges.current.get(chatId)));
      setLiveWork(current => current?.kind === 'question' && result.data.exchanges.some(exchange => exchange.requestId === current.requestId && exchange.status !== 'pending' && exchange.status !== 'running') ? null : current);
    } catch { /* The saved answer and live activity remain usable offline. */ }
  };

  const rewindChat = async (exchange: InboxAssistantExchange) => {
    const chatId = activeChatRef.current;
    const text = editQuestion.trim();
    if (!chatId || !text || request.current || rewinding) return;
    const version = ++generation.current;
    metadataGeneration.current++;
    setRewinding(true);
    setError(null);
    try {
      const result = await window.electronAPI.inboxAssistant.rewindChat({ chatId, exchangeId: exchange.id });
      if (!mounted.current || version !== generation.current || activeChatRef.current !== chatId) return;
      if (!result.success) throw new Error(result.error);
      if (result.data.chat.id !== chatId) throw new Error('The conversation rewind belongs to a different chat.');
      chatRevisions.current.set(chatId, (chatRevisions.current.get(chatId) ?? 0) + 1);
      completedExchanges.current.delete(chatId);
      drafts.current.set(chatId, { question: text, accountIds: result.data.accountIds });
      applyChat(result.data.chat, accounts);
      setLiveWork(null);
      setActivityOpen(false);
      setActivitySelection('live');
      setEditingExchangeId(null);
      setEditQuestion('');
      setDraftFormOpen(false);
      onCloseSourcePane?.();
      focusQuestionWhenReady.current = true;
    } catch (cause) {
      if (mounted.current && version === generation.current) setError(cause instanceof Error ? cause.message : 'Could not rewind this conversation.');
    } finally {
      if (mounted.current && version === generation.current) setRewinding(false);
    }
  };

  const restoreRewind = async () => {
    const chatId = activeChatRef.current;
    if (!chatId || request.current || rewinding) return;
    const version = ++generation.current;
    metadataGeneration.current++;
    setRewinding(true);
    setError(null);
    try {
      const result = await window.electronAPI.inboxAssistant.restoreRewindChat({ chatId });
      if (!mounted.current || version !== generation.current || activeChatRef.current !== chatId) return;
      if (!result.success) throw new Error(result.error);
      if (result.data.id !== chatId) throw new Error('The restored conversation belongs to a different chat.');
      chatRevisions.current.set(chatId, (chatRevisions.current.get(chatId) ?? 0) + 1);
      completedExchanges.current.delete(chatId);
      drafts.current.delete(chatId);
      applyChat(result.data, accounts);
      setLiveWork(null);
      setActivityOpen(false);
      setActivitySelection('live');
      setEditingExchangeId(null);
      setEditQuestion('');
      setDraftFormOpen(false);
      onCloseSourcePane?.();
    } catch (cause) {
      if (mounted.current && version === generation.current) setError(cause instanceof Error ? cause.message : 'Could not restore the previous conversation.');
    } finally {
      if (mounted.current && version === generation.current) setRewinding(false);
    }
  };

  /** After a failed or stopped question: refresh the mail list if the exchange main saved for it changed mail. */
  const refreshMailAfterFailure = async (chatId: string, requestId: string) => {
    try {
      const result = await window.electronAPI.inboxAssistant.chat(chatId);
      if (result.success && changedMail(result.data.exchanges.find(exchange => exchange.requestId === requestId))) mailChangeListener.current?.();
    } catch { /* The mail list catches up on its next refresh. */ }
  };

  const ask = async (event?: FormEvent) => {
    event?.preventDefault();
    const text = question.trim();
    const chatId = activeChatRef.current;
    const accountIds = selectedAccountIds;
    if (!text || !chatId || accountIds.length === 0 || loading || chatLoading || creating || rewinding || editingExchangeId || request.current) return;
    // The composer stays focusable while other work runs (see its readOnly), so
    // Enter can still submit the form; the Send button's own guards apply here.
    if (draftCreating || actionCreating || modeSaving || stoppingRequestId) return;
    const requestId = globalThis.crypto.randomUUID();
    const chatRevision = chatRevisions.current.get(chatId) ?? 0;
    const run = startWork(chatId, requestId, { kind: 'question', question: text, activities: [], status: 'running', coverage: [], warnings: [] });
    submittedQuestions.current.set(chatId, { requestId, question, revision: composerRevisions.current.get(chatId) ?? 0, chatRevision });
    setActivitySelection('live');
    setPendingQuestion(text);
    setAccountPickerOpen(false);
    setError(null);
    let mailNotified = false;
    try {
      const previous = exchanges.filter(exchange => !exchange.status || exchange.status === 'completed').at(-1);
      const result = await window.electronAPI.inboxAssistant.ask({
        requestId, chatId, question: text, accountIds: [...accountIds],
        ...(previous ? { previousExchangeId: previous.id } : {}),
      });
      // A change the agent applied, or an earlier one it undid, under "Approve for me" changed mail.
      if (result.success && (!result.data.chatId || result.data.chatId === chatId) && changedMail(result.data)) {
        mailNotified = true;
        onMailChanged?.();
        if (cancelledRequests.current.has(requestId)) {
          cacheExchange(chatId, result.data, chatRevision);
          if (isVisibleRequest(chatId, requestId)) {
          setLiveWork(current => (current?.status === 'cancelled' || current?.status === 'stopping') && current.question === text ? { ...current, kind: 'action' } : current);
          }
        }
      }
      if (!result.success) throw new Error(result.error);
      if (result.data.chatId && result.data.chatId !== chatId) throw new Error('The answer belongs to a different conversation.');
      if (cancelledRequests.current.has(requestId)) return;
      acknowledgeQuestion(chatId, requestId);
      const completed = { ...result.data, requestId: result.data.requestId ?? requestId, status: result.data.status ?? 'completed' as const, updatedAt: result.data.updatedAt ?? Date.now(), activities: result.data.activities ?? run.work.activities };
      run.work = { ...run.work, status: completed.status === 'failed' ? 'error' : completed.status === 'stopped' ? 'cancelled' : 'done' };
      cacheExchange(chatId, completed, chatRevision);
      if (!isVisibleRequest(chatId, requestId)) return;
      setLiveWork(null);
      setActivitySelection(current => current === 'live' ? completed.id : current);
    } catch (cause) {
      // A run that failed or was stopped after the agent changed mail returns
      // no exchange: main saved it, so read it back for the mail list.
      if (!mailNotified) void refreshMailAfterFailure(chatId, requestId);
      const message = cause instanceof Error ? cause.message : 'Could not answer this question. Please try again.';
      run.work = { ...run.work, status: 'error', error: message };
      if (isVisibleRequest(chatId, requestId) && !cancelledRequests.current.has(requestId)) {
        setError(message, requestId);
        setLiveWork(current => current ? { ...current, status: 'error', error: message } : current);
      }
    } finally {
      finishRequest(requestId);
      void refreshSummaries();
      void refreshSelectedChat(chatId);
    }
  };

  const setActionMode = async (mode: InboxAssistantActionMode) => {
    const chatId = activeChatRef.current;
    if (!chatId || request.current || modeSaving) return;
    const version = ++modeGeneration.current;
    setModeSaving(true);
    try {
      // Letting the agent change mail without a card is chosen with what it
      // covers in view, never by one stray click. Asking first never asks.
      if (mode === 'approve_for_me') {
        const confirmed = await requestConfirm({ title: 'Let Inbox Agent change mail without asking?', message: ACTION_MODE_DESCRIPTION.approve_for_me,
          confirmLabel: 'Approve for me', destructive: false });
        // Declined, another chat opened, or the view reset meanwhile: this chat keeps its mode.
        if (!confirmed || !mounted.current || version !== modeGeneration.current || activeChatRef.current !== chatId) return;
      }
      const result = await window.electronAPI.inboxAssistant.updateChat({ chatId, actionMode: mode });
      if (!mounted.current || version !== modeGeneration.current || activeChatRef.current !== chatId) return;
      if (!result.success) throw new Error(result.error);
      if (activeChatRef.current === chatId) setActiveChat(current => current ? { ...current, actionMode: mode } : current);
      setChats(current => updateSummary(current, result.data));
    } catch (cause) { if (mounted.current && version === modeGeneration.current && activeChatRef.current === chatId) setError(cause instanceof Error ? cause.message : 'Could not change the action mode.'); }
    finally { if (mounted.current && version === modeGeneration.current) setModeSaving(false); }
  };

  const decideChangeSet = async (exchange: InboxAssistantExchange, changeSet: InboxAgentChangeSet, decision: 'approve' | 'cancel' | 'undo', itemIds?: string[]) => {
    const chatId = activeChatRef.current;
    if (!chatId || request.current) return;
    const confirmationKey = `change-confirmation:${changeSet.id}`;
    if (pendingChatMutations.current.has(confirmationKey)) return;
    const chosen = changeSet.items.filter(item => itemIds?.includes(item.id));
    if (decision === 'approve' && !chosen.length) return;
    const guarded = chosen.filter(item => item.protectedReason).length;
    // The card is the approval. Two cases ask once more: Trash, as the mail
    // view does, and protected emails the user ticked against the agent's default.
    if (decision === 'approve' && (changeSet.action === 'trash' || guarded > 0)) {
      pendingChatMutations.current.add(confirmationKey);
      const approval = { id: globalThis.crypto.randomUUID(), chatId, title: chats.find(chat => chat.id === chatId)?.title ?? activeChat?.title ?? 'Inbox Agent' };
      setPendingApproval(approval);
      let confirmed = false;
      try {
        const emails = `${chosen.length} ${chosen.length === 1 ? 'email' : 'emails'}`;
        confirmed = await requestConfirm(changeSet.action === 'trash'
          ? { title: 'Move selected emails to Trash?', message: `Move ${emails} to Trash?${chosen.length < changeSet.items.length ? ` Only ${chosen.length} of ${changeSet.items.length} proposed emails are included.` : ''}${guarded ? ` ${guarded} of them ${guarded === 1 ? 'is' : 'are'} protected.` : ''} You can restore them from Trash or undo this here. This does not permanently delete them.`, confirmLabel: 'Move to Trash', destructive: true }
          : { title: 'Include protected emails?', message: `${guarded} of the ${emails} you selected ${guarded === 1 ? 'is' : 'are'} protected (for example a security code, a financial record or starred mail). Apply the change to ${guarded === 1 ? 'it' : 'them'} too?`, confirmLabel: 'Apply to selected' });
      } finally {
        pendingChatMutations.current.delete(confirmationKey);
        if (mounted.current) setPendingApproval(current => current?.id === approval.id ? null : current);
      }
      if (!confirmed || !mounted.current || activeChatRef.current !== chatId || request.current) return;
    }
    await sendDecision(chatId, exchange, { id: changeSet.id, summary: mailDecisionLabel(changeSet, decision, itemIds) }, decision, itemIds ? { itemIds } : {});
  };

  /** A setting-change card's decision. The card itself is the approval: its existing-mail option starts unticked. */
  const decideSettingChange = async (exchange: InboxAssistantExchange, change: InboxAgentSettingChange, decision: 'approve' | 'cancel' | 'undo', includeExisting?: boolean) => {
    const chatId = activeChatRef.current;
    if (!chatId || request.current) return;
    await sendDecision(chatId, exchange, { id: change.id, summary: decision === 'undo' ? `Undoing: ${change.summary}` : decision === 'cancel' ? `Cancelling: ${change.summary}` : change.summary }, decision, includeExisting ? { includeExisting: true } : {});
  };

  const sendDecision = async (chatId: string, exchange: InboxAssistantExchange, card: { id: string; summary: string }, decision: 'approve' | 'cancel' | 'undo',
    extra: Pick<InboxAgentChangeSetRequest, 'itemIds' | 'includeExisting'>) => {
    const requestId = globalThis.crypto.randomUUID();
    const chatRevision = chatRevisions.current.get(chatId) ?? 0;
    const approval = decision === 'approve' && extra.itemIds ? { id: card.id, itemIds: extra.itemIds } : undefined;
    setError(null);
    const run = startWork(chatId, requestId, { kind: 'action', approval, question: card.summary, activities: [], status: 'running', coverage: [], warnings: [] });
    setActivitySelection('live');
    onCloseSourcePane?.();
    try {
      const result = await window.electronAPI.inboxAssistant.changeSet({ requestId, chatId, exchangeId: exchange.id, changeSetId: card.id, decision, ...extra });
      if (result.success && result.data.chatId && result.data.chatId !== chatId) throw new Error('The receipt belongs to a different conversation.');
      if (result.success && decision !== 'cancel') onMailChanged?.();
      if (!result.success) throw new Error(result.error);
      cacheExchange(chatId, result.data, chatRevision);
      if (!isVisibleRequest(chatId, requestId) || cancelledRequests.current.has(requestId)) return;
      setLiveWork(null);
    } catch (cause) {
      const failure = cause instanceof Error ? cause.message : 'Could not change these emails.';
      run.work = { ...run.work, status: 'error', error: failure };
      if (isVisibleRequest(chatId, requestId) && !cancelledRequests.current.has(requestId)) {
        setError(failure);
        setLiveWork(current => current ? { ...current, status: 'error', error: failure } : current);
      }
    } finally {
      finishRequest(requestId);
      void refreshSummaries();
      void refreshSelectedChat(chatId);
    }
  };

  const renameChat = async (event: FormEvent) => {
    event.preventDefault();
    const chatId = activeChatRef.current;
    const title = renameDraft.trim();
    if (!chatId || !title || renameSaving) return;
    setRenameSaving(true);
    metadataGeneration.current++;
    try {
      const result = await window.electronAPI.inboxAssistant.renameChat({ chatId, title });
      if (!result.success) throw new Error(result.error);
      if (!mounted.current) return;
      setChats(current => updateSummary(current, result.data));
      if (activeChatRef.current === chatId) {
        setActiveChat(current => current?.id === chatId ? { ...current, ...result.data } : current);
        setRenaming(false);
      }
    } catch (cause) {
      if (mounted.current && activeChatRef.current === chatId) setError(cause instanceof Error ? cause.message : 'Could not rename this conversation.');
    } finally {
      if (mounted.current && activeChatRef.current === chatId) setRenameSaving(false);
    }
  };

  const markChatPending = (chatId: string, pending: boolean) => {
    if (pending) pendingChatMutations.current.add(chatId);
    else pendingChatMutations.current.delete(chatId);
    if (mounted.current) setPendingChatIds(new Set(pendingChatMutations.current));
  };
  const createEmailDraft = async (event: FormEvent) => {
    event.preventDefault();
    const chatId = activeChatRef.current;
    if (!chatId || !exchanges.length || !onOpenDraft || request.current || !accounts.some(account => account.id === draftAccountId)) return;
    const requestId = globalThis.crypto.randomUUID();
    const run = startWork(chatId, requestId, { kind: 'draft', question: 'Draft email from conversation', activities: [], status: 'running', coverage: [], warnings: [] });
    setActivitySelection('live');
    setDraftFormOpen(false);
    setError(null);
    try {
      const instructions = draftInstructions.trim();
      const result = await window.electronAPI.inboxAssistant.draftEmail({ requestId, chatId, accountId: draftAccountId, ...(instructions ? { instructions } : {}), ...(draftMeeting ? { meeting: draftMeeting } : {}) });
      if (!result.success) throw new Error(result.error);
      if (result.data.chatId !== chatId || result.data.accountId !== draftAccountId) throw new Error('The draft belongs to a different conversation or sending account.');
      if (!isVisibleRequest(chatId, requestId) || cancelledRequests.current.has(requestId)) return;
      setLiveWork(current => current ? { ...current, status: 'done' } : current);
      onOpenDraft(result.data);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Could not prepare this draft.';
      run.work = { ...run.work, status: 'error', error: message };
      if (isVisibleRequest(chatId, requestId) && !cancelledRequests.current.has(requestId)) {
        setError(message);
        setLiveWork(current => current ? { ...current, status: 'error', error: message } : current);
      }
    } finally {
      finishRequest(requestId);
      void refreshSummaries();
      void refreshSelectedChat(chatId);
    }
  };
  const togglePinned = async (chat: InboxAssistantChatSummary) => {
    if (pendingChatMutations.current.has(chat.id) || pendingDeletion.current) return;
    markChatPending(chat.id, true);
    setChatListError(null);
    metadataGeneration.current++;
    try {
      const result = await window.electronAPI.inboxAssistant.updateChat({ chatId: chat.id, pinned: !chat.pinned });
      if (!result.success) throw new Error(result.error);
      if (!mounted.current) return;
      metadataGeneration.current++;
      setChats(current => updateSummary(current, result.data));
      setActiveChat(current => current?.id === chat.id ? { ...current, ...result.data } : current);
    } catch (cause) {
      if (mounted.current) setChatListError(cause instanceof Error ? cause.message : 'Could not update this conversation.');
    } finally { markChatPending(chat.id, false); }
  };
  const deleteChat = async (chat: InboxAssistantChatSummary) => {
    if (pendingDeletion.current || pendingChatMutations.current.has(chat.id)) return;
    pendingDeletion.current = true;
    setDeletePending(true);
    markChatPending(chat.id, true);
    setChatListError(null);
    try {
      const confirmed = await requestConfirm({ title: 'Delete conversation', message: `Delete “${chat.title}” and its saved questions and answers? This cannot be undone.`, confirmLabel: 'Delete conversation', destructive: true });
      if (!confirmed || !mounted.current) return;
      if (activeChatRef.current === chat.id) stop();
      metadataGeneration.current++;
      const result = await window.electronAPI.inboxAssistant.deleteChat(chat.id);
      if (!result.success) throw new Error(result.error);
      if (!mounted.current) return;
      metadataGeneration.current++;
      setChats(result.data.chats);
      drafts.current.delete(chat.id);
      submittedQuestions.current.delete(chat.id);
      completedExchanges.current.delete(chat.id);
      chatWork.current.delete(chat.id);
      chatRevisions.current.set(chat.id, (chatRevisions.current.get(chat.id) ?? 0) + 1);
      if (activeChatRef.current === chat.id) {
        const next = result.data.chats.find(item => item.id === result.data.activeChatId) ?? result.data.chats[0];
        if (next) await selectChat(next.id);
        else await newChat();
      }
    } catch (cause) {
      if (mounted.current) setChatListError(cause instanceof Error ? cause.message : 'Could not delete this conversation.');
    } finally {
      pendingDeletion.current = false;
      if (mounted.current) setDeletePending(false);
      markChatPending(chat.id, false);
    }
  };

  // A failed question already has one accessible error in its saved answer.
  // Match the request because IPC and saved-history fallbacks can differ.
  // Other action/connection errors retain their own banner.
  const errorInSavedAnswer = !!errorState?.requestId && exchanges.some(exchange => exchange.status === 'failed'
    && exchange.requestId === errorState.requestId);
  const scopeAccountIds = overview ? overviewAccountIds : selectedAccountIds;
  const setScopeAccountIds = overview ? setOverviewAccountIds : setSelectedAccountIds;
  const allAccountsSelected = accounts.length > 0 && scopeAccountIds.length === accounts.length;
  const scopeLabel = allAccountsSelected ? `All accounts (${accounts.length})` : `${scopeAccountIds.length} of ${accounts.length} accounts`;
  const singleAccount = scopeAccountIds.length === 1 ? accounts.find(account => account.id === scopeAccountIds[0]) : undefined;
  const selectedExchange = exchanges.find(exchange => exchange.id === activitySelection);
  const selectedRun = activeChat?.runs?.find(run => `run:${run.requestId}` === activitySelection);
  const inspection: WorkInspection | null = activitySelection === 'live' ? liveWork : selectedExchange ? {
    question: selectedExchange.question, activities: selectedExchange.activities ?? [], status: selectedExchange.status === 'failed' ? 'error' : selectedExchange.status === 'stopped' ? 'cancelled' : selectedExchange.status === 'pending' || selectedExchange.status === 'running' ? 'running' : 'done',
    coverage: selectedExchange.answer.coverage, warnings: coverageWarnings(selectedExchange),
    error: selectedExchange.error, exchange: selectedExchange,
  } : selectedRun ? workFromRun(selectedRun) : null;
  const viewActivity = (selection: string, trigger: HTMLButtonElement) => {
    onCloseSourcePane?.();
    activityTrigger.current = trigger;
    setActivitySelection(selection);
    setActivityOpen(true);
  };
  const closeActivity = () => {
    setActivityOpen(false);
    if (!visibleRef.current) return;
    if (activityTrigger.current?.isConnected) activityTrigger.current.focus();
    else if (visibleRef.current) questionInput.current?.focus();
  };
  const activeTitle = chats.find(chat => chat.id === activeChatId)?.title ?? activeChat?.title ?? 'New conversation';
  const actionMode = chats.find(chat => chat.id === activeChatId)?.actionMode ?? activeChat?.actionMode ?? 'review';
  const busy = loading || chatLoading || creating || draftCreating || actionCreating || modeSaving || rewinding || !!stoppingRequestId;
  const workRunning = !!pendingQuestion || draftCreating || actionCreating;
  const runningRequest = request.current;
  const backgroundRuns = [...chatWork.current.values()].filter(run => run.chatId !== activeChatId);
  const backgroundRunCount = backgroundRuns.length;
  const backgroundRequestId = backgroundRuns[0]?.requestId ?? null;
  const backgroundChatId = backgroundRuns[0]?.chatId ?? null;
  const backgroundTitle = chats.find(chat => chat.id === backgroundChatId)?.title ?? 'Inbox Agent';
  // Cards the user has not answered: of this chat as it stands on screen, of the others as main lists them.
  const waitingHere = waitingApproval(exchanges.flatMap(exchange => [...(exchange.changeSets ?? []), ...(exchange.settingChanges ?? [])]), Date.now());
  const waitingElsewhere = chats.filter(chat => chat.id !== activeChatId && !chatWork.current.has(chat.id) && (chat.waitingApproval?.until ?? 0) > Date.now());
  const waitingChat = waitingHere ? { chatId: activeChatId, title: activeTitle, ...waitingHere } : waitingElsewhere[0]
    && { chatId: waitingElsewhere[0].id, title: waitingElsewhere[0].title, ...waitingElsewhere[0].waitingApproval! };
  const attention = pendingApproval ?? waitingChat;
  // Work that runs is shown first; the card is still there when it ends.
  const attentionId = pendingApproval?.id ?? (runningRequest || backgroundRunCount ? null : waitingChat?.id ?? null);
  const waiting = [pendingApproval?.id, waitingHere?.id, ...chats.map(chat => chat.id !== activeChatId && (chat.waitingApproval?.until ?? 0) > Date.now() ? chat.waitingApproval!.id : '')].filter(Boolean).join(' ');
  const waitingUntil = waitingChat?.until;
  const [, setExpired] = useState(0);
  useEffect(() => {
    if (!waitingUntil) return;
    const timer = setTimeout(() => setExpired(value => value + 1), Math.max(0, waitingUntil - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [waitingUntil]);
  const reportedChatId = runningRequest ? activeChatId : backgroundChatId ?? attention?.chatId ?? activeChatId;
  const reportedTitle = runningRequest ? activeTitle : backgroundChatId ? backgroundTitle : attention?.title ?? activeTitle;
  const runningChatIds = new Set(chatWork.current.keys());
  const displayedExchanges = exchanges.filter(exchange => !runningRequest || exchange.requestId !== runningRequest || (exchange.status !== 'pending' && exchange.status !== 'running'));
  const workStatus = stoppingRequestId ? 'Stopping…' : workRunning ? liveWork?.activities.at(-1)?.message || (liveWork?.kind === 'draft' ? 'Preparing draft from conversation' : liveWork?.kind === 'action' ? liveWork.question : 'Preparing email search')
    : liveWork?.status === 'error' ? 'Request failed' : liveWork?.status === 'cancelled' ? 'Stopped' : 'Ready';
  useEffect(() => {
    stateListener.current?.({ chatId: reportedChatId, title: reportedTitle, requestId: runningRequest ?? backgroundRequestId, running: !!runningRequest || backgroundRunCount > 0,
      status: runningRequest ? workStatus : backgroundRunCount ? `${backgroundRunCount} ${backgroundRunCount === 1 ? 'chat working' : 'chats working'} in background` : attentionId ? 'Awaiting your approval' : workStatus,
      attentionId, waiting, loaded: !loading && !loadError, ended: lastEnd });
  }, [reportedChatId, reportedTitle, runningRequest, workStatus, backgroundRequestId, backgroundRunCount, attentionId, waiting, loading, loadError, lastEnd]);

  useEffect(() => {
    if (!activeChatId || !chatWork.current.has(activeChatId)) return;
    let disposed = false;
    let fetching = false;
    const chatId = activeChatId;
    const poll = async () => {
      if (fetching || disposed || activeChatRef.current !== chatId) return;
      fetching = true;
      try {
        const result = await window.electronAPI.inboxAssistant.chat(chatId);
        if (disposed || activeChatRef.current !== chatId || !result.success) return;
        const local = chatWork.current.get(chatId);
        if (!local) return;
        acknowledgeSavedQuestions(result.data);
        setActiveChat(result.data);
        setExchanges(mergeChatExchanges(result.data.exchanges, completedExchanges.current.get(chatId)));
        if (!local.external) return;
        if (result.data.activeRun?.requestId === local.requestId) {
          local.work = { ...workFromRun(result.data.activeRun), ...(local.stopping ? { status: 'stopping' as const } : {}) };
          local.sequence = result.data.activeRun.activities.at(-1)?.sequence ?? local.sequence;
          showWork(local);
        } else {
          chatWork.current.delete(chatId);
          const saved = result.data.runs?.find(run => run.requestId === local.requestId);
          setLastEnd(saved ? endOfWork({ stopping: local.stopping, work: workFromRun(saved) }) : null);
          showWork();
          setWorkRevision(value => value + 1);
        }
      } catch { /* Keep the existing live record and retry while offline. */ }
      finally { fetching = false; }
    };
    const timer = setInterval(() => void poll(), 1_500);
    return () => { disposed = true; clearInterval(timer); };
  }, [acknowledgeSavedQuestions, activeChatId, workRevision, showWork]);

  useEffect(() => {
    if (![...chatWork.current.values()].some(run => run.external)) return;
    let disposed = false;
    let fetching = false;
    const timer = setInterval(() => {
      if (fetching) return;
      fetching = true;
      void window.electronAPI.inboxAssistant.chats().then(result => {
        if (disposed || !result.success) return;
        setChats(result.data.chats);
        let changed = false;
        for (const run of chatWork.current.values()) {
          if (run.external && run.chatId !== activeChatRef.current && !result.data.chats.some(chat => chat.id === run.chatId && chat.activeRun?.requestId === run.requestId)) {
            chatWork.current.delete(run.chatId); changed = true;
            // Its answer is not read here: the note says that it ended, not how.
            setLastEnd(null);
          }
        }
        restoreExternalRuns(result.data.chats);
        if (changed) setWorkRevision(value => value + 1);
      }).catch(() => {}).finally(() => { fetching = false; });
    }, 2_000);
    return () => { disposed = true; clearInterval(timer); };
  }, [workRevision, restoreExternalRuns]);

  const scopePickerLocked = loading || (!overview && (!!pendingQuestion || busy));
  const renderAccountPicker = (inHeader = false) => <div ref={accountPicker} className={compact ? 'min-w-0 flex-1' : 'relative'} onKeyDown={event => {
    if (event.key === 'Escape' && accountPickerOpen) { event.stopPropagation(); setAccountPickerOpen(false); accountPicker.current?.querySelector('button')?.focus(); }
  }}>
    {compact ? <button type="button" aria-label="Accounts to search" aria-expanded={accountPickerOpen} aria-controls="assistant-account-picker" onClick={() => setAccountPickerOpen(open => !open)} disabled={scopePickerLocked} title={singleAccount?.email ?? scopeLabel} className="flex h-8 max-w-full items-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"><Mail aria-hidden="true" className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{singleAccount?.email ?? scopeLabel}</span><ChevronDown aria-hidden="true" className="h-3 w-3 shrink-0" /></button>
      : <AccountSelectorTrigger label={singleAccount?.email ?? scopeLabel} secondaryLabel={singleAccount ? scopeLabel : undefined} expanded={accountPickerOpen} controls="assistant-account-picker" onClick={() => setAccountPickerOpen(open => !open)} disabled={scopePickerLocked} avatar={<span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-sm font-medium text-primary-foreground">{singleAccount ? (singleAccount.name || singleAccount.email).charAt(0).toUpperCase() : <Mail className="h-4 w-4" />}</span>} />}
    {accountPickerOpen && <fieldset id="assistant-account-picker" disabled={scopePickerLocked} className={`assistant-raised absolute z-30 overflow-y-auto rounded-xl border border-border bg-background p-2 shadow-xl ${compact ? `${inHeader ? 'top-full mt-2' : 'bottom-full mb-2'} left-3 right-3 max-h-[min(50vh,calc(100cqh-10rem))]` : 'left-0 top-full mt-2 max-h-[50vh] w-full'}`}>
      <legend className="sr-only">Accounts to search</legend>
      <div className="mb-1 flex items-center justify-between gap-2 px-2 py-1"><span className="text-xs font-medium">Search accounts</span><button type="button" onClick={() => setAccountPickerOpen(false)} aria-label="Close account picker" className="rounded-md p-1 text-muted-foreground hover:bg-accent"><X className="h-3.5 w-3.5" /></button></div>
      <button type="button" onClick={() => setScopeAccountIds(accounts.map(account => account.id))} className="mb-1 flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-primary hover:bg-accent"><Check className="h-3.5 w-3.5" />Select all accounts</button>
      {accounts.map(account => <label key={account.id} className="flex cursor-pointer items-center gap-3 rounded-lg p-2 hover:bg-accent"><input type="checkbox" checked={scopeAccountIds.includes(account.id)} onChange={event => setScopeAccountIds(current => event.target.checked ? [...current, account.id] : current.filter(id => id !== account.id))} className="h-4 w-4 shrink-0 accent-primary" /><span className="min-w-0 text-sm"><span className="block truncate">{account.email}</span>{account.name && <span className="block truncate text-xs text-muted-foreground">{account.name}</span>}</span></label>)}
    </fieldset>}
  </div>;
  const modeControl = <label className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground"><span className="sr-only">Action mode</span><select aria-label="Action mode" value={actionMode} disabled={busy || !!pendingQuestion || !activeChatId} onChange={event => void setActionMode(event.target.value as InboxAssistantActionMode)} title={ACTION_MODE_DESCRIPTION[actionMode]} className={`assistant-raised max-w-40 rounded-lg bg-background text-xs ${compact ? 'h-8 border border-border/70 px-2' : 'h-9 border border-border px-2'}`}><option value="review">Ask for approval</option><option value="approve_for_me">Approve for me</option></select></label>;
  const compactButton = 'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-40';
  const workActive = workRunning || !!stoppingRequestId;
  const renderStopButton = (label: string, iconOnly = false) => <button type="button" onClick={stop} disabled={!!stoppingRequestId && !stopFailed} aria-label={label} title={stoppingRequestId ? stopFailed ? 'Retry stop' : 'Stopping…' : 'Stop the current review or request'} className={iconOnly ? 'assistant-composer-action assistant-composer-stop' : 'flex min-h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-red-300 bg-red-50 px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-500 disabled:cursor-wait disabled:opacity-70 dark:border-red-400/50 dark:bg-red-400/10 dark:text-red-200 dark:hover:bg-red-400/20'}>{stoppingRequestId && !stopFailed ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Square aria-hidden="true" className="h-3.5 w-3.5 fill-current" />}<span className={iconOnly ? 'sr-only' : undefined}>{stoppingRequestId ? stopFailed ? 'Retry stop' : 'Stopping…' : 'Stop'}</span></button>;
  const renderWorkBar = (inSource = false) => <div role="group" aria-label={inSource ? 'Agent work while reading email' : 'Current agent work'} className={`assistant-chrome flex min-h-12 shrink-0 items-center gap-3 border-b border-border bg-muted/20 px-3 py-2 ${compact ? '' : 'px-5'}`}>
    <button type="button" onClick={event => viewActivity('live', event.currentTarget)} aria-label={inSource ? 'View activity from email' : stoppingRequestId ? 'View stopping activity' : 'View current activity'} aria-expanded={activityOpen && activitySelection === 'live'} aria-controls="assistant-activity-panel" className="flex min-w-0 flex-1 items-center gap-2 rounded-lg py-1 text-left text-xs text-muted-foreground hover:text-foreground"><Loader2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0 animate-spin" /><span className="truncate" title={workStatus}>{stopFailed ? 'Stop could not be confirmed' : workStatus}</span><ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 -rotate-90" /></button>
    {inSource && renderStopButton('Stop work from email')}
  </div>;

  return (
    <section className="assistant-theme relative flex h-full min-h-0 w-full min-w-0 overflow-hidden bg-background [container-type:size]" aria-label="Inbox Agent">
      {compact && chatListOpen && <button type="button" aria-label="Dismiss conversations" onClick={() => setChatListOpen(false)} className="absolute inset-0 z-20 bg-foreground/10" />}
      <nav aria-label="Assistant chats" onKeyDown={event => { if (event.key === 'Escape') setChatListOpen(false); }} className={`assistant-surface min-h-0 w-64 min-w-64 shrink-0 flex-col border-r border-border bg-card ${compact ? chatListOpen ? 'absolute inset-y-0 left-0 z-30 flex shadow-xl' : 'hidden' : chatListOpen ? 'fixed inset-y-0 left-0 z-30 flex shadow-xl md:static md:z-auto md:shadow-none' : 'hidden md:flex'}`}>
        {!compact && <div className="flex h-14 shrink-0 items-center justify-center gap-2.5 border-b border-border px-2"><img src="./icon.svg" alt="" aria-hidden="true" className="h-10 w-10 shrink-0 object-contain" /><img src="./wordmark.svg" alt="SarvInbox" className="h-5 w-auto object-contain dark:hidden" /><img src="./wordmark-dark.svg" alt="" aria-hidden="true" className="hidden h-5 w-auto object-contain dark:block" /></div>}
        <div className="shrink-0 space-y-3 p-3">
          <div className={`flex items-center justify-between ${compact ? '' : 'md:hidden'}`}><span className="text-sm font-semibold">{compact ? 'Conversations' : 'Inbox Agent'}</span><button type="button" onClick={() => setChatListOpen(false)} aria-label="Close conversations" className="rounded-lg p-1.5 text-muted-foreground hover:bg-accent"><X className="h-4 w-4" /></button></div>
          {!compact && renderAccountPicker()}
          <button type="button" onClick={showOverview} aria-current={overview ? 'page' : undefined} className={`flex min-h-10 w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium ${overview ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'}`}><LayoutDashboard aria-hidden="true" className="h-4 w-4" />Overview</button>
          <button type="button" onClick={() => void newChat()} disabled={loading || creating || deletePending} className="assistant-primary-action flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">{creating ? <Loader2 className="h-5 w-5 animate-spin" /> : <Plus className="h-5 w-5" />}New conversation</button>
        </div>
        <ChatSidebar chats={chats} activeChatId={overview ? null : activeChatId} pendingChatIds={pendingChatIds} runningChatIds={runningChatIds} deletePending={deletePending} error={chatListError} onSelect={chatId => void selectChat(chatId)} onTogglePinned={chat => void togglePinned(chat)} onDelete={chat => void deleteChat(chat)} />
      </nav>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col [container-type:inline-size]">
        {overview ? <header className="assistant-chrome relative flex shrink-0 flex-wrap items-center gap-3 border-b border-border/70 px-5 py-4">
          <button type="button" onClick={() => setChatListOpen(open => !open)} aria-label="Show conversations" aria-expanded={chatListOpen} className={`${compactButton} ${compact ? '' : 'md:hidden'}`}><Menu className="h-4 w-4" /></button>
          <h1 className="min-w-0 flex-1 text-base font-semibold">Inbox overview</h1>
          {compact && renderAccountPicker(true)}
          <button type="button" disabled={loading || creating} onClick={() => activeChatId ? void selectChat(activeChatId) : void newChat()} aria-label="Open conversations" className="rounded-lg border border-border px-3 py-2 text-xs font-medium hover:bg-accent disabled:opacity-50">Conversations</button>
        </header> : <header className={`assistant-chrome flex shrink-0 items-center border-b border-border/70 ${compact ? 'gap-1 px-3 py-2' : 'relative flex-wrap gap-x-3 gap-y-2 px-5 py-3'}`}>
          <button type="button" onClick={() => setChatListOpen(open => !open)} aria-label="Show conversations" title="Conversations" aria-expanded={chatListOpen} className={`${compactButton} ${compact ? '' : 'md:hidden'}`}><Menu className="h-4 w-4" /></button>
          <button type="button" onClick={showOverview} aria-label="Open Inbox overview" title="Overview" className={compactButton}><LayoutDashboard className="h-4 w-4" /></button>
          <div className={compact ? 'min-w-0 flex-1' : 'min-w-40 flex-1'}>
            {!compact && <p className="mb-1 truncate text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Inbox Agent</p>}
            {renaming ? <form onSubmit={event => void renameChat(event)} className="flex flex-wrap items-center gap-2"><input autoFocus={visible} aria-label="Conversation name" value={renameDraft} onChange={event => setRenameDraft(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setRenaming(false); }} maxLength={120} disabled={renameSaving} className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-sm" /><button type="submit" disabled={!renameDraft.trim() || renameSaving} className="rounded px-2 py-1 text-xs font-medium text-primary hover:bg-accent disabled:opacity-50">{renameSaving ? 'Saving…' : 'Save name'}</button><button type="button" onClick={() => setRenaming(false)} className="rounded px-2 py-1 text-xs hover:bg-accent">Cancel</button></form> : <div className="flex min-w-0 items-center gap-1"><h1 title={activeTitle} className={`truncate font-semibold ${compact ? 'text-sm' : 'text-base'}`}>{activeTitle}</h1><button type="button" onClick={() => { setRenameDraft(activeTitle); setRenaming(true); }} disabled={busy || !activeChatId} aria-label="Rename conversation" title="Rename conversation" className="shrink-0 rounded-lg p-1.5 text-muted-foreground/70 hover:bg-accent hover:text-foreground disabled:opacity-40"><Pencil className="h-3 w-3" /></button></div>}
          </div>
          {(chats.find(chat => chat.id === activeChatId)?.rewindAvailable ?? activeChat?.rewindAvailable) && <button type="button" disabled={busy || !!pendingQuestion} onClick={() => void restoreRewind()} title="Restore the previous conversation. Mail changes are preserved." aria-label="Restore previous conversation" className={compact ? compactButton : 'rounded-lg border border-border px-3 py-2 text-xs font-medium hover:bg-accent disabled:opacity-40'}>{compact ? <RotateCcw className="h-4 w-4" /> : 'Restore previous conversation'}</button>}
          {!compact && modeControl}
          <button type="button" disabled={busy || !!pendingQuestion || !exchanges.length || !accounts.length || !onOpenDraft} onClick={() => { const from = accounts.find(account => account.id === defaultDraftAccountId) ?? singleAccount ?? accounts[0]; setDraftAccountId(from?.id ?? ''); setDraftFormOpen(open => !open); }} aria-label="Draft email" title="Draft email from this conversation" aria-expanded={draftFormOpen} aria-controls="assistant-draft-form" className={compact ? compactButton : 'flex h-9 shrink-0 items-center gap-2 rounded-lg border border-border px-3 text-xs font-medium hover:bg-accent disabled:opacity-40'}><MailPlus className="h-4 w-4" />{!compact && <span className="[@container_(max-width:30rem)]:hidden">Draft email</span>}</button>
          {compact && <button type="button" onClick={() => void newChat()} disabled={loading || creating || deletePending} aria-label="New conversation" title="New conversation" className={compactButton}>{creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}</button>}
          {draftFormOpen && <form id="assistant-draft-form" aria-label="Draft from conversation" onSubmit={event => void createEmailDraft(event)} onKeyDown={event => { if (event.key === 'Escape') setDraftFormOpen(false); }} className={`assistant-raised absolute z-20 mt-2 space-y-4 overflow-y-auto rounded-xl border border-border bg-background p-4 shadow-xl ${compact ? 'left-3 right-3 top-12 max-h-[calc(100%-5rem)]' : 'right-4 top-full max-h-[calc(100vh-12rem)] w-96 max-w-[calc(100vw-3rem)]'}`}><h2 className="text-sm font-semibold">Draft from conversation</h2><label className="block space-y-1 text-xs font-medium"><span>From</span><select autoFocus={visible} aria-label="Draft sending account" value={draftAccountId} onChange={event => setDraftAccountId(event.target.value)} className="block w-full rounded-md border border-border bg-background px-2 py-2 text-sm">{accounts.map(account => <option key={account.id} value={account.id}>{account.email}</option>)}</select></label><label className="block space-y-1 text-xs font-medium"><span>Instructions (optional)</span><textarea aria-label="Draft instructions" value={draftInstructions} onChange={event => setDraftInstructions(event.target.value)} maxLength={4000} rows={3} placeholder="For example, summarize the quotation and ask for feedback." className="max-h-40 w-full resize-none rounded-md border border-border bg-background px-2 py-2 text-sm font-normal" /></label><MeetingDraftFields value={draftMeeting} onChange={setDraftMeeting} /><div className="flex justify-end gap-2"><button type="button" onClick={() => setDraftFormOpen(false)} className="rounded-md px-3 py-2 text-xs hover:bg-accent">Cancel</button><button type="submit" disabled={!!draftMeeting && (!Number.isFinite(draftMeeting.startMs) || !Number.isFinite(draftMeeting.endMs))} className="assistant-primary-action rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">Create draft</button></div></form>}
        </header>}

        {workActive && renderWorkBar()}
        {waitingElsewhere.length > 0 && <div aria-label="Approvals in other conversations" className="flex shrink-0 flex-wrap gap-2 border-b border-border px-4 py-2">{waitingElsewhere.map(chat => <button key={chat.id} type="button" onClick={() => void selectChat(chat.id)} className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"><Bot aria-hidden="true" className="h-3 w-3 shrink-0 text-primary" /><span className="truncate">{chat.title} · Awaiting your approval</span></button>)}</div>}
        {backgroundRuns.length > 0 && <div aria-label="Background agent work" className="flex shrink-0 flex-wrap gap-2 border-b border-border px-4 py-2">{backgroundRuns.map(run => <button key={run.requestId} type="button" onClick={() => void selectChat(run.chatId)} className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"><Loader2 aria-hidden="true" className="h-3 w-3 shrink-0 animate-spin text-primary" /><span className="truncate">{chats.find(chat => chat.id === run.chatId)?.title ?? 'Another conversation'} · Working in background</span></button>)}</div>}
        {!overview && !!activeChat?.usage?.calls.length && <div className="shrink-0 border-b border-border px-4 py-2"><AssistantUsage usage={activeChat?.usage} variant="conversation" compact={compact} /></div>}

        {overview ? <div aria-label="Overview content" className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
          {loading ? <p role="status" className="flex items-center gap-2 p-5 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Loading overview…</p> : loadError ? <div role="alert" className="m-5 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm"><p>{loadError}</p><button type="button" onClick={() => void load()} className="mt-3 font-medium underline">Try again</button></div> : <AssistantDashboard accountIds={overviewAccountIds} chats={chats} visible={visible} compact={compact} currentConversationUsage={activeChat?.usage} currentConversationTitle={activeTitle} onChoosePrompt={text => void newChat({ question: text, accountIds: [...overviewAccountIds] })} onOpenConversation={chatId => void selectChat(chatId)} onNewConversation={() => void newChat()} onNavigateToSource={onNavigateToSource} onReplyToSource={onReplyToSource} onOpenCalendarEvent={onOpenCalendarEvent} />}
        </div> : <div ref={messages} aria-label="Conversation messages" onWheel={leaveEnd} onTouchMove={leaveEnd} onPointerDown={leaveEnd} onKeyDown={leaveEnd} className={`min-h-0 flex-1 overflow-y-auto overscroll-contain ${compact ? 'px-4 py-5' : 'px-5 py-6'}`} aria-live="polite" aria-busy={busy || !!pendingQuestion}><div className={compact ? 'space-y-6' : 'space-y-8'}>
          {loading ? <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Loading conversations…</p> : loadError ? <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm"><p>{loadError}</p><button onClick={() => void load()} className="mt-3 font-medium underline">Try again</button></div> : chatLoading ? <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{creating ? 'Creating conversation…' : 'Loading conversation…'}</p> : chatError ? <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm"><p>{chatError}</p><button type="button" onClick={() => activeChatId ? void selectChat(activeChatId, true) : void newChat()} className="mt-3 font-medium underline">Try again</button></div> : <>
            {accounts.length === 0 && <p role="status" className="text-sm text-muted-foreground">Connect an email account to ask Inbox Agent about your mail.</p>}
            {exchanges.length === 0 && !liveWork && <div className={`mx-auto flex w-full max-w-3xl flex-col justify-center ${compact ? 'space-y-5 py-3' : 'space-y-6 py-10'}`}><div className="space-y-3"><span className="inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-primary/10 text-primary"><Bot className="h-6 w-6" /></span><h2 className={`${compact ? 'text-xl' : 'text-2xl'} font-semibold tracking-tight`}>Work on your inbox</h2><p className="text-sm text-muted-foreground">Search your mail, review unread conversations, and catch messages that missed categorization.</p></div><div className={`grid gap-2 ${compact ? 'grid-cols-1' : 'sm:grid-cols-2'}`}>{starterActions.map(({ title, description, question: text, Icon }) => <button key={title} type="button" disabled={!accounts.length || !activeChatId} onClick={() => { changeQuestion(text); if (visibleRef.current) questionInput.current?.focus(); }} className={`assistant-surface flex items-start gap-3 rounded-lg border border-border text-left hover:bg-accent disabled:opacity-50 ${compact ? 'p-3' : 'p-4'}`}><Icon className="mt-0.5 h-5 w-5 shrink-0 text-primary" /><span className="space-y-1"><span className="block text-sm font-medium">{title}</span><span className="block text-xs leading-5 text-muted-foreground">{description}</span></span></button>)}</div><div className="flex flex-wrap gap-2">{starterQuestions.map(text => <button key={text} type="button" disabled={!accounts.length || !activeChatId} onClick={() => { changeQuestion(text); if (visibleRef.current) questionInput.current?.focus(); }} className="rounded-full border border-border px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50">{text}</button>)}</div></div>}
            {displayedExchanges.map(exchange => <Answer key={exchange.id} compact={compact} exchange={exchange} onNavigateToSource={onNavigateToSource} onViewActivity={viewActivity} activityExpanded={activityOpen && activitySelection === exchange.id} userMessage={{ visible, onEdit: () => { setEditingExchangeId(exchange.id); setEditQuestion(exchange.question); }, disabled: busy || !!pendingQuestion, ...(editingExchangeId === exchange.id ? { editValue: editQuestion, onEditChange: setEditQuestion, onCancelEdit: () => setEditingExchangeId(null), onSaveEdit: () => void rewindChat(exchange) } : {}) }} approval={liveWork?.status === 'running' ? liveWork.approval : undefined} actionBusy={busy || !!pendingQuestion || !!editingExchangeId || pendingApproval?.chatId === activeChatId} undo={undoTargets(exchange, exchanges)} onChangeSet={(changeSet, decision, itemIds, owner) => void decideChangeSet(owner ?? exchange, changeSet, decision, itemIds)} onSettingChange={(change, decision, includeExisting, owner) => void decideSettingChange(owner ?? exchange, change, decision, includeExisting)} />)}
            {!!activeChat?.runs?.some(run => run.kind !== 'question' && run.requestId !== runningRequest) && <details aria-label="Drafts and mail actions" className="assistant-surface rounded-xl border border-border p-3"><summary className="cursor-pointer text-xs font-medium text-muted-foreground">Drafts and mail actions</summary><div className="mt-3 space-y-4">{activeChat.runs.filter(run => run.kind !== 'question' && run.requestId !== runningRequest).map(run => <article key={run.requestId} aria-label={`Work record: ${run.question}`} className="space-y-2 border-t border-border pt-3"><p className="text-sm font-medium">{run.question}</p><p className="text-xs text-muted-foreground">{run.status === 'completed' ? 'Completed' : run.status === 'stopped' ? 'Stopped' : run.status === 'failed' ? 'Failed' : 'In progress'}</p>{run.error && <p className="text-xs text-destructive">{run.error}</p>}<div className="flex flex-wrap gap-3"><button type="button" onClick={event => viewActivity(`run:${run.requestId}`, event.currentTarget)} className="text-xs text-primary hover:underline">View activity</button>{run.draft && onOpenDraft && <button type="button" onClick={() => onOpenDraft(run.draft!)} className="text-xs text-primary hover:underline">Open draft</button>}</div><AssistantUsage usage={run.usage} compact={compact} /></article>)}</div></details>}
            {liveWork && <div className="space-y-5" role={workRunning ? 'status' : undefined}>{liveWork.kind !== 'draft' && liveWork.kind !== 'action' && <UserMessage question={liveWork.question} visible={visible} onEdit={!workRunning && !stoppingRequestId ? () => { changeQuestion(liveWork.question); if (visibleRef.current) questionInput.current?.focus(); } : undefined} />}{!workActive && <button type="button" onClick={event => viewActivity('live', event.currentTarget)} aria-label={workRunning ? 'View current activity' : liveWork.status === 'stopping' ? 'View stopping activity' : liveWork.status === 'done' ? 'View draft activity' : liveWork.status === 'error' ? 'View failed activity' : 'View stopped activity'} aria-expanded={activityOpen && activitySelection === 'live'} aria-controls="assistant-activity-panel" className="flex max-w-full items-center gap-2 rounded-lg border border-border px-3 py-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground">{workRunning ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : <Activity className="h-3.5 w-3.5 shrink-0" />}<span className="truncate">{liveWork.status === 'running' ? workStatus : liveWork.status === 'done' ? 'Draft ready · View activity' : liveWork.status === 'stopping' ? 'Stopping… · View activity' : liveWork.status === 'cancelled' ? 'Stopped · View activity' : 'Failed · View activity'}</span><ChevronDown className="h-3.5 w-3.5 shrink-0 -rotate-90" /></button>}</div>}
          </>}
        </div></div>}
        {!overview && error && !errorInSavedAnswer && <p role="alert" className="mx-5 mb-3 shrink-0 rounded-lg bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
        {!overview && <form onSubmit={event => void ask(event)} className={`assistant-composer ${compact ? 'assistant-composer-compact' : ''}`}>
          <label htmlFor="inbox-assistant-question" className="sr-only">Message Inbox Agent</label>
          <div className="assistant-raised assistant-composer-input">
            <textarea ref={questionInput} id="inbox-assistant-question" value={question} maxLength={4000} readOnly={loading || chatLoading || creating || rewinding} aria-busy={!!pendingQuestion || busy} disabled={!!editingExchangeId || !!loadError || !!chatError || !accounts.length || !activeChatId} onChange={event => changeQuestion(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} rows={1} placeholder="Message Inbox Agent…" className="assistant-composer-textarea" />
            {workActive ? renderStopButton(stoppingRequestId ? stopFailed ? 'Retry stop' : 'Stopping request' : draftCreating ? 'Stop drafting' : 'Stop answering', true) : <button type="submit" disabled={!question.trim() || selectedAccountIds.length === 0 || busy || !!editingExchangeId || !!loadError || !!chatError || !activeChatId} aria-label="Ask Inbox Agent" title="Send message" className="assistant-primary-action assistant-composer-action assistant-composer-send"><ArrowUp aria-hidden="true" className="h-4 w-4" /></button>}
          </div>
          {compact && <div className="assistant-composer-options">{renderAccountPicker()}{modeControl}</div>}
          {selectedAccountIds.length === 0 && !loading && <p className="text-xs text-muted-foreground">Choose at least one account.</p>}
          {/* The question just sent stays in the box until it is saved: that one is on its way. */}
          {workActive && !!question.trim() && question.trim() !== pendingQuestion?.trim() && <p role="status" className="pl-4 text-xs text-muted-foreground">You can send this when the answer is ready.</p>}
        </form>}
      </div>
      {sourcePane ? <div aria-label="Assistant email source" data-assistant-source="true" className={`inset-y-0 right-0 z-40 flex min-h-0 flex-col border-l border-border bg-background shadow-xl ${compact ? 'absolute w-full' : 'fixed w-[min(56rem,100vw)] lg:static lg:z-auto lg:h-full lg:w-1/2 lg:shrink-0 lg:shadow-none'}`}>{workActive && renderWorkBar(true)}<div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">{sourcePane}</div></div> : activityOpen && inspection && <ActivitySidebar inspection={inspection} accounts={accounts} onClose={closeActivity} compact={compact} visible={visible} stopButton={workActive ? renderStopButton('Stop work from activity') : undefined} />}
    </section>
  );
}
