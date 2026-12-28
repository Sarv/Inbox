import type { FilterRule, FilterCondition, FilterAction, FilterField, FilterOperator, FilterActionType } from '@sarvinbox/core';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { Loader2, Trash2, Plus, Pencil, X, Filter as FilterIcon, GripVertical, AlertCircle } from 'lucide-react';
import { useState, useEffect, useRef } from 'react';

import { useAccountFolders } from '../../hooks/useAccountFolders';
import { useSettingsTab, useUnsavedText } from '../../hooks/useUnsavedText';
import { useEmailStore } from '../../store/email-store';
import { accountDisplayLabel } from '../../store/helpers';
import { accountLabels, useLabelsOf } from '../../utils/account-labels';
import { consumePendingFilterDraft } from '../../utils/filter-draft-bridge';
import { isConfirmDialogOpen } from '../../utils/modal-alert';
import { trapDialogTab } from '../../utils/modal-focus';
import { useConfirm } from '../ConfirmDialog';
import { NewLabelDialog } from '../NewLabelDialog';
import { OpenAccountLabel } from '../OpenAccountLabel';
import { Tooltip } from '../Tooltip';

import { BlockedSendersPanel } from './BlockedSendersPanel';

const log = createLogger('FiltersTab');

const FIELD_LABELS: Record<FilterField, string> = {
  from: 'From', to: 'To', cc: 'Cc', subject: 'Subject', body: 'Body', domain: 'Sender domain',
};
const OPERATOR_LABELS: Record<FilterOperator, string> = {
  contains: 'contains', notContains: 'does not contain', equals: 'equals', startsWith: 'starts with', endsWith: 'ends with',
};
const ACTION_LABELS: Record<FilterActionType, string> = {
  markRead: 'Mark as read', star: 'Star', archive: 'Archive', delete: 'Delete (move to Trash)',
  moveToSpam: 'Move to Spam', moveToFolder: 'Move to folder', applyLabel: 'Apply label',
  skipAI: 'Skip AI checks',
};
/** The actions offered in the "Then" rows. "Skip AI checks" is its own tickbox. */
/** The "Apply label" dropdown's entry that opens the New label dialog; never saved. */
const NEW_LABEL_OPTION = '__new_label__';

const ROW_ACTION_TYPES = (Object.keys(ACTION_LABELS) as FilterActionType[]).filter(t => t !== 'skipAI');

const emptyCondition = (): FilterCondition => ({ field: 'from', operator: 'contains', value: '' });
const emptyAction = (): FilterAction => ({ type: 'markRead' });

interface DraftRule {
  id?: string;
  name: string;
  matchType: 'all' | 'any';
  conditions: FilterCondition[];
  actions: FilterAction[];
  stopProcessing: boolean;
  applyToExisting: boolean;
  /** Keep the background AI away from matching mail (a `skipAI` action when saved). */
  skipAI: boolean;
}

const emptyDraft = (): DraftRule => ({
  name: '', matchType: 'all', conditions: [emptyCondition()], actions: [emptyAction()], stopProcessing: false, applyToExisting: false,
  // On by default for every new filter: mail the user set a filter for is
  // mail they have decided about, and the AI leaves it alone.
  skipAI: true,
});

/** The actions a draft saves: its rows, plus `skipAI` when ticked. */
const draftActions = (draft: Pick<DraftRule, 'actions' | 'skipAI'>): FilterAction[] => [
  ...draft.actions.filter(a => a.type !== 'skipAI'),
  ...(draft.skipAI ? [{ type: 'skipAI' as const }] : []),
];

const summarize = (rule: FilterRule): string => {
  const conds = rule.conditions
    .map(c => `${FIELD_LABELS[c.field]} ${OPERATOR_LABELS[c.operator]} "${c.value}"`)
    .join(rule.matchType === 'all' ? ' AND ' : ' OR ');
  const acts = rule.actions.map(a => ACTION_LABELS[a.type] + (a.value ? `: ${a.value}` : '')).join(', ');
  return `${conds || 'no conditions'} → ${acts || 'no actions'}`;
};

/** What an action still needs before it does anything, or null. A folder or label the account no longer has is none. */
const missingFrom = (action: FilterAction, folders: ReadonlyArray<{ path: string }>, labels: ReadonlyArray<{ name: string }>): string | null => {
  if (action.type === 'applyLabel') return !action.value || (labels.length > 0 && !labels.some((label) => label.name === action.value)) ? 'a label' : null;
  if (action.type !== 'moveToFolder') return null;
  const gone = folders.length > 0 && !folders.some((folder) => folder.path === action.value);
  return !action.value || gone ? 'a folder' : null;
};

/** What a filter with a Body condition does with new mail, whose text is not there when filters run. */
const bodyConditionNote = (draft: Pick<DraftRule, 'matchType' | 'conditions'>): string => (
  draft.matchType === 'any' && draft.conditions.some((c) => c.field !== 'body' && c.value.trim())
    ? 'New mail arrives without its text, so for new mail only the other conditions count. "Skip AI checks" uses all of them.'
    : 'New mail arrives without its text, so this filter does not act on it yet. "Skip AI checks" still works, and you can apply the filter to existing emails.'
);

/** The answer to a filters call. A call that fails outright is a refusal too, with this page's own sentence. */
async function ask<T extends { success: boolean; error?: string }>(what: string, call: () => Promise<T>, failure: string): Promise<{ ok: true; answer: T } | { ok: false; error: string; answer?: T }> {
  try {
    const answer = await call();
    return answer.success ? { ok: true, answer } : { ok: false, error: answer.error || failure, answer };
  } catch (error) {
    log.error(`${what} failed:`, errorDiagnostic(error));
    return { ok: false, error: failure };
  }
}

const emails = (n: number) => `${n.toLocaleString()} existing email${n === 1 ? '' : 's'}`;

export function FiltersTab() {
  const [subTab, setSubTab] = useSettingsTab<'filters' | 'blocked'>('filters');
  const { confirm, confirmDialog } = useConfirm();
  // Whose filters these are, named in every call and in the heading. The active
  // account's, unless a filter was started from another account's mail (All Inboxes).
  const activeAccountId = useEmailStore(s => s.activeAccountId) ?? undefined;
  const [accountId, setAccountId] = useState(activeAccountId);
  const accountLabel = useEmailStore(s => accountDisplayLabel(s.accounts, accountId));
  const { folders, failed: foldersFailed } = useAccountFolders(accountId ?? null, true);
  const labels = useLabelsOf(accountId);
  const [rules, setRules] = useState<FilterRule[]>([]);
  const [loading, setLoading] = useState(false);
  /** The filters could not be read. Not the same as having none. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftRule | null>(null);
  /** The draft as it was opened, to tell whether closing would lose anything. */
  const openedAs = useRef('');
  const editor = useRef<HTMLDivElement>(null);
  /** Why the filter in the form was not saved. */
  const [saveError, setSaveError] = useState<string | null>(null);
  /** The action row whose "Apply label" is creating a label, or null. */
  const [newLabelFor, setNewLabelFor] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: 'done' | 'working' | 'failed' } | null>(null);
  /** How many stored emails the draft matches; null while unknown, 'failed' when it could not be counted. */
  const [matchCount, setMatchCount] = useState<number | 'failed' | null>(null);
  const [countingMatches, setCountingMatches] = useState(false);

  /** The account on the page now: the answer about another one comes too late. */
  const shownAccount = useRef(accountId);
  shownAccount.current = accountId;
  const load = async () => {
    setLoading(true);
    const res = await ask('loading the filters', () => window.electronAPI.filters.list(accountId), 'Could not load your filters.');
    if (shownAccount.current !== accountId) return;
    if (res.ok && res.answer.data) setRules(res.answer.data);
    setLoadError(res.ok ? null : res.error);
    setLoading(false);
  };

  useEffect(() => {
    setRules([]);
    void load();
  }, [accountId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Another account was opened: its filters now. Never under an open form, whose
  // filter would then be saved, and applied, in the wrong mailbox.
  useEffect(() => { if (!draft) setAccountId(activeAccountId); }, [activeAccountId]); // eslint-disable-line react-hooks/exhaustive-deps

  // A message that something worked goes by itself; a failure stays until the next action.
  useEffect(() => {
    if (notice?.tone !== 'done') return;
    const t = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const openEditor = (opened: DraftRule) => {
    openedAs.current = JSON.stringify(opened);
    setSaveError(null);
    setNotice(null);
    setDraft(opened);
  };

  const isChanged = !!draft && JSON.stringify(draft) !== openedAs.current;
  useUnsavedText(isChanged);

  /** Close the form. Asks first when that would throw away something the user entered. */
  const closeEditor = async () => {
    if (!draft || saving) return;
    if (isChanged && !(await confirm({
      title: draft.id ? 'Discard your changes?' : 'Discard this filter?',
      message: draft.id ? 'What you changed in this filter is not saved.' : 'This filter is not saved.',
      confirmLabel: 'Discard',
      cancelLabel: 'Keep editing',
    }))) return;
    setDraft(null);
  };

  // Escape belongs to the form while it is open: the mail shortcuts behind it
  // would jump to the Inbox and drop everything entered here. A dialog on top of
  // the form (New label, a question about leaving it) takes the key itself.
  useEffect(() => {
    if (!draft) return;
    const onKey = (e: KeyboardEvent) => {
      const covered = isConfirmDialogOpen() || newLabelFor !== null;
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (covered || e.isComposing) return;
        e.preventDefault();
        void closeEditor();
      } else if (!covered) trapDialogTab(e, editor.current);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  });

  // If we arrived here from "Create filter" in Advanced Search, open the form
  // pre-filled with the search criteria (the user just picks the actions + saves).
  useEffect(() => {
    const seed = consumePendingFilterDraft();
    if (!seed) return;
    setSubTab('filters');
    setAccountId(seed.accountId ?? activeAccountId);
    openEditor({
      ...emptyDraft(),
      name: seed.name,
      matchType: seed.matchType,
      conditions: seed.conditions.length ? seed.conditions : [emptyCondition()],
      ...(seed.actions ? { actions: seed.actions } : {}),
    });
  }, []);

  // Live preview of how many existing emails the draft would match. Runs while
  // "apply to existing" is ticked and refreshes (debounced) as conditions change.
  useEffect(() => {
    if (!draft || !draft.applyToExisting) { setMatchCount(null); return; }
    const valid = draft.conditions.filter(c => c.value.trim());
    if (valid.length === 0) { setMatchCount(null); return; }
    const matchType = draft.matchType;
    let current = true;
    setCountingMatches(true);
    const t = window.setTimeout(async () => {
      const res = await ask('counting matches', () => window.electronAPI.filters.countMatches({ matchType, conditions: valid }, accountId), '');
      // A slow count of what was typed before must not replace the newer one.
      if (!current) return;
      setMatchCount(res.ok ? (res.answer.data?.count ?? 0) : 'failed');
      setCountingMatches(false);
    }, 400);
    return () => { current = false; window.clearTimeout(t); };
  }, [accountId, draft?.applyToExisting, draft?.matchType, JSON.stringify(draft?.conditions)]);

  /** Why an action of the draft would do nothing, as the Save button says it. */
  const incomplete = draft?.actions.map((action) => missingFrom(action, folders, labels)).find(Boolean) ?? null;

  const saveDraft = async () => {
    if (!draft || incomplete) return;
    const cleanConditions = draft.conditions.filter(c => c.value.trim());
    const actions = draftActions(draft);
    if (!draft.name.trim() || cleanConditions.length === 0 || actions.length === 0) return;
    setSaving(true);
    setSaveError(null);
    const { id, applyToExisting } = draft;
    const payload = {
      name: draft.name.trim(),
      matchType: draft.matchType,
      conditions: cleanConditions,
      actions,
      stopProcessing: draft.stopProcessing,
    };
    const { filters } = window.electronAPI;
    const res = await ask('saving a filter', () => (id ? filters.update(id, payload, accountId) : filters.create(payload, accountId)), 'Could not save the filter. Try again.');
    setSaving(false);
    // The form stays as it is: what was entered is still there to save again.
    if (!res.ok) { setSaveError(res.error); return; }
    setDraft(null);
    await load();
    const ruleId = id ?? res.answer.data?.id;
    if (!applyToExisting || !ruleId) return;
    setNotice({ text: 'Applying the filter to existing emails…', tone: 'working' });
    const applied = await ask('applying a filter to existing emails', () => filters.applyToExisting(ruleId, accountId), 'Could not apply the filter to existing emails.');
    const count = applied.answer?.data?.count ?? 0;
    if (applied.ok) setNotice({ text: `Filter applied to ${emails(count)}.`, tone: 'done' });
    else setNotice({ text: `Filter saved${count > 0 ? ` and applied to ${emails(count)}` : ''}. ${applied.error}`, tone: 'failed' });
  };

  /** A change to the list that main refused: say why, and show the list as it really is. */
  const listChangeRefused = (error: string) => {
    setNotice({ text: error, tone: 'failed' });
    void load();
  };

  const toggleRule = async (rule: FilterRule) => {
    setNotice(null);
    const enabled = !rule.enabled;
    const res = await ask('switching a filter', () => window.electronAPI.filters.update(rule.id, { enabled }, accountId), `Could not turn the filter ${enabled ? 'on' : 'off'}. Try again.`);
    if (!res.ok) { listChangeRefused(res.error); return; }
    setRules(prev => prev.map(r => (r.id === rule.id ? { ...r, enabled } : r)));
  };

  const deleteRule = async (rule: FilterRule) => {
    const ok = await confirm({
      title: 'Delete filter',
      message: `Delete the filter "${rule.name}"? This can't be undone.`,
      confirmLabel: 'Delete',
    });
    if (!ok) return;
    setNotice(null);
    const res = await ask('deleting a filter', () => window.electronAPI.filters.delete(rule.id, accountId), 'Could not delete the filter. Try again.');
    if (!res.ok) { listChangeRefused(res.error); return; }
    setRules(prev => prev.filter(r => r.id !== rule.id));
  };

  const editRule = (rule: FilterRule) => {
    openEditor({
      id: rule.id,
      name: rule.name,
      matchType: rule.matchType,
      conditions: rule.conditions.length ? rule.conditions : [emptyCondition()],
      // A filter that only skips the AI opens with no action rows.
      actions: rule.actions.filter(a => a.type !== 'skipAI'),
      stopProcessing: rule.stopProcessing,
      applyToExisting: false,
      skipAI: rule.actions.some(a => a.type === 'skipAI'),
    });
  };

  // Drag-to-reorder: the top rule is highest priority (runs first). On drop we
  // persist the new order; the backend reassigns priorities top-to-bottom.
  const handleDrop = async (dropIndex: number) => {
    const from = dragIndex;
    setDragIndex(null);
    if (from === null || from === dropIndex) return;
    const reordered = [...rules];
    const [moved] = reordered.splice(from, 1);
    reordered.splice(dropIndex, 0, moved);
    setNotice(null);
    setRules(reordered); // optimistic
    const res = await ask('reordering the filters', () => window.electronAPI.filters.reorder(reordered.map(r => r.id), accountId), 'Could not save the new order of your filters. Try again.');
    if (!res.ok) listChangeRefused(res.error);
  };

  // Draft field mutators
  const patchCondition = (i: number, patch: Partial<FilterCondition>) =>
    setDraft(d => d && { ...d, conditions: d.conditions.map((c, idx) => (idx === i ? { ...c, ...patch } : c)) });
  const patchAction = (i: number, patch: Partial<FilterAction>) =>
    setDraft(d => d && { ...d, actions: d.actions.map((a, idx) => (idx === i ? { ...a, ...patch } : a)) });

  return (
    <div className="w-full min-w-0">
      {confirmDialog}
      {newLabelFor !== null && (
        // The new label is picked for the row that asked for it, so the user
        // does not have to leave the filter to make one and come back.
        <NewLabelDialog labels={labels} onClose={() => setNewLabelFor(null)}
          accountId={accountId === activeAccountId ? undefined : accountId}
          onCreated={(name) => {
            patchAction(newLabelFor, { value: name });
            if (accountId && accountId !== activeAccountId) void accountLabels.reload(accountId);
          }} />
      )}
      {/* Sub-tabs: Filters | Blocked (nested inside the one Settings tab) */}
      <div className="flex gap-1 border-b border-border mb-6">
        {([['filters', 'Filters'], ['blocked', 'Blocked']] as const).map(([id, label]) => (
          <button
            key={id}
            onClick={() => setSubTab(id)}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${
              subTab === id
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground hover:border-border'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {subTab === 'blocked' ? (
        <BlockedSendersPanel />
      ) : (
      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="min-w-0 truncate text-sm font-semibold text-muted-foreground uppercase tracking-wider">
            Filters{rules.length > 0 ? ` (${rules.length})` : ''}
            <OpenAccountLabel accountId={accountId} />
          </h3>
          {!draft && (
            <button
              onClick={() => openEditor(emptyDraft())}
              className="shrink-0 text-xs px-3 py-1.5 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 flex items-center gap-1.5"
            >
              <Plus className="h-3 w-3" /> New filter
            </button>
          )}
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Automatically act on incoming mail. Rules run in priority order when a message arrives —
          <span className="font-medium"> #1 is highest (runs first)</span>, then #2, #3, and so on. Drag to reorder.
          {' '}Mail in Sent, Drafts, Trash and Spam is left alone.
        </p>

        {notice && (
          <div
            role={notice.tone === 'failed' ? 'alert' : 'status'}
            className={`mb-4 flex items-center gap-2 rounded-md border px-3 py-2 text-sm ${
              notice.tone === 'failed' ? 'border-destructive/40 bg-destructive/10 text-destructive'
                : notice.tone === 'working' ? 'border-border bg-muted/30 text-muted-foreground'
                  : 'border-green-200 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-900/20 dark:text-green-200'
            }`}
          >
            {notice.tone === 'working' && <Loader2 className="h-4 w-4 shrink-0 animate-spin" />}
            {notice.text}
          </div>
        )}

        {/* Editor */}
        {draft && (
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4"
            // The press, not the click: a drag that starts in a field (selecting
            // its text) and ends out here is a click on the backdrop to the browser.
            onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); void closeEditor(); } }}
          >
            <div
              ref={editor}
              role="dialog"
              aria-modal="true"
              aria-label={draft.id ? 'Edit filter' : 'New filter'}
              className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-lg border border-border bg-background p-5 shadow-xl space-y-4"
            >
            <div className="flex items-center justify-between">
              <input
                type="text"
                autoFocus
                placeholder="Filter name"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                className="flex-1 px-3 py-2 border border-border rounded-md bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
              />
              <Tooltip content="Cancel" delayMs={40}>
                <button onClick={() => void closeEditor()} className="ml-2 p-2 text-muted-foreground hover:text-foreground" aria-label="Cancel editing">
                  <X className="h-4 w-4" />
                </button>
              </Tooltip>
            </div>

            {accountLabel && (
              <p className="text-sm text-muted-foreground">
                For mail in <span className="font-medium text-foreground">{accountLabel}</span>
              </p>
            )}

            {/* Match type */}
            <div className="flex items-center gap-2 text-sm">
              <span className="text-muted-foreground">Match</span>
              <select
                aria-label="How many conditions must match"
                value={draft.matchType}
                onChange={(e) => setDraft({ ...draft, matchType: e.target.value as 'all' | 'any' })}
                className="px-2 py-1 border border-border rounded-md bg-background text-sm"
              >
                <option value="all">all conditions</option>
                <option value="any">any condition</option>
              </select>
            </div>

            {/* Conditions */}
            <div className="space-y-2">
              {draft.conditions.map((c, i) => (
                <div key={i} className="flex items-center gap-2">
                  <select aria-label={`Condition ${i + 1}: where to look`} value={c.field} onChange={(e) => patchCondition(i, { field: e.target.value as FilterField })}
                    className="px-2 py-1.5 border border-border rounded-md bg-background text-sm">
                    {(Object.keys(FIELD_LABELS) as FilterField[]).map(f => <option key={f} value={f}>{FIELD_LABELS[f]}</option>)}
                  </select>
                  <select aria-label={`Condition ${i + 1}: how to compare`} value={c.operator} onChange={(e) => patchCondition(i, { operator: e.target.value as FilterOperator })}
                    className="px-2 py-1.5 border border-border rounded-md bg-background text-sm">
                    {(Object.keys(OPERATOR_LABELS) as FilterOperator[]).map(o => <option key={o} value={o}>{OPERATOR_LABELS[o]}</option>)}
                  </select>
                  <input type="text" placeholder="value" aria-label={`Condition ${i + 1}: value`} value={c.value} onChange={(e) => patchCondition(i, { value: e.target.value })}
                    className="flex-1 px-3 py-1.5 border border-border rounded-md bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/50" />
                  <Tooltip content="Remove condition" delayMs={40}>
                    <button
                      onClick={() => setDraft({ ...draft, conditions: draft.conditions.filter((_, idx) => idx !== i) })}
                      disabled={draft.conditions.length === 1}
                      className="p-1.5 text-muted-foreground hover:text-destructive disabled:opacity-30"
                      aria-label="Remove condition"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </Tooltip>
                </div>
              ))}
              <button onClick={() => setDraft({ ...draft, conditions: [...draft.conditions, emptyCondition()] })}
                className="text-xs text-primary hover:underline flex items-center gap-1">
                <Plus className="h-3 w-3" /> Add condition
              </button>
              {draft.conditions.some((c) => c.field === 'body') && (
                <p className="text-xs text-muted-foreground">{bodyConditionNote(draft)}</p>
              )}
            </div>

            {/* Actions */}
            <div className="space-y-2 border-t border-border pt-3">
              <span className="text-xs text-muted-foreground uppercase tracking-wider">Then</span>
              {draft.actions.map((a, i) => (
                <div key={i} className="flex items-center gap-2">
                  <select aria-label={`Action ${i + 1}`} value={a.type} onChange={(e) => patchAction(i, { type: e.target.value as FilterActionType, value: undefined })}
                    className="px-2 py-1.5 border border-border rounded-md bg-background text-sm">
                    {ROW_ACTION_TYPES.map(t => <option key={t} value={t}>{ACTION_LABELS[t]}</option>)}
                  </select>
                  {a.type === 'moveToFolder' && (
                    <select aria-label={`Action ${i + 1}: folder`} value={a.value ?? ''} onChange={(e) => patchAction(i, { value: e.target.value })}
                      className="flex-1 px-2 py-1.5 border border-border rounded-md bg-background text-sm">
                      <option value="">{foldersFailed ? 'The folders could not be loaded' : 'Select folder…'}</option>
                      {folders.map(f => <option key={f.id} value={f.path}>{f.path}</option>)}
                    </select>
                  )}
                  {a.type === 'applyLabel' && (
                    labels.length > 0 ? (
                      <select aria-label={`Action ${i + 1}: label`} value={a.value ?? ''}
                        onChange={(e) => (e.target.value === NEW_LABEL_OPTION ? setNewLabelFor(i) : patchAction(i, { value: e.target.value }))}
                        className="flex-1 px-2 py-1.5 border border-border rounded-md bg-background text-sm">
                        <option value="">Select label…</option>
                        {labels.map(l => <option key={l.id} value={l.name}>{l.name}</option>)}
                        <option value={NEW_LABEL_OPTION}>+ Create new label…</option>
                      </select>
                    ) : (
                      <button type="button" onClick={() => setNewLabelFor(i)}
                        className="flex-1 flex items-center gap-1 px-1 text-xs text-primary hover:underline">
                        <Plus className="h-3 w-3" /> Create new label
                      </button>
                    )
                  )}
                  <Tooltip content="Remove action" delayMs={40}>
                    <button
                      onClick={() => setDraft({ ...draft, actions: draft.actions.filter((_, idx) => idx !== i) })}
                      disabled={draft.actions.length === 1 && !draft.skipAI}
                      className="p-1.5 text-muted-foreground hover:text-destructive disabled:opacity-30"
                      aria-label="Remove action"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </Tooltip>
                </div>
              ))}
              <button onClick={() => setDraft({ ...draft, actions: [...draft.actions, emptyAction()] })}
                className="text-xs text-primary hover:underline flex items-center gap-1">
                <Plus className="h-3 w-3" /> Add action
              </button>
              <label className="flex items-start gap-2 pt-1 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={draft.skipAI}
                  disabled={draft.skipAI && draft.actions.length === 0}
                  onChange={(e) => setDraft({ ...draft, skipAI: e.target.checked })}
                />
                <span>
                  Skip AI checks
                  <span className="block text-xs text-muted-foreground">
                    No AI reads matching emails in the background: it won't categorize, prioritize, act on or draft
                    replies to them, or take contact details from them. You can still ask it about one yourself.
                  </span>
                </span>
              </label>
            </div>

            <div className="flex items-end justify-between gap-4 border-t border-border pt-3">
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm text-muted-foreground">
                  <input type="checkbox" checked={draft.stopProcessing} onChange={(e) => setDraft({ ...draft, stopProcessing: e.target.checked })} />
                  Stop processing further filters if this matches
                </label>
                <label className="flex items-center gap-2 text-sm text-muted-foreground">
                  <input type="checkbox" checked={draft.applyToExisting} onChange={(e) => setDraft({ ...draft, applyToExisting: e.target.checked })} />
                  Also apply to matching existing emails
                  {draft.applyToExisting && (
                    <span className="text-xs text-muted-foreground/80">
                      {countingMatches
                        ? '(counting…)'
                        : matchCount === 'failed'
                          ? '(could not be counted)'
                          : matchCount != null
                            ? `(${matchCount.toLocaleString()} matching)`
                            : ''}
                    </span>
                  )}
                </label>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                {incomplete && <span id="filter-incomplete" className="text-xs text-muted-foreground">Choose {incomplete}</span>}
                <button
                  onClick={saveDraft}
                  disabled={saving || !!incomplete || !draft.name.trim() || !draft.conditions.some(c => c.value.trim()) || draftActions(draft).length === 0}
                  aria-describedby={incomplete ? 'filter-incomplete' : undefined}
                  className="px-4 py-2 bg-primary text-primary-foreground rounded-md text-sm font-medium hover:bg-primary/90 disabled:opacity-50 flex items-center gap-2"
                >
                  {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                  {draft.id ? 'Save filter' : 'Create filter'}
                </button>
              </div>
            </div>
            {saveError && <p role="alert" className="text-sm text-destructive">{saveError}</p>}
            </div>
          </div>
        )}

        {/* Rules list */}
        <div className="border border-border rounded-lg overflow-hidden">
          {loading ? (
            <div className="flex items-center justify-center py-8"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
          ) : loadError ? (
            <div role="alert" className="flex flex-col items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
              <AlertCircle className="h-8 w-8 text-destructive" />
              <p>{loadError}</p>
              <button type="button" onClick={() => void load()} className="font-medium text-primary hover:underline">Try again</button>
            </div>
          ) : rules.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
              <FilterIcon className="h-8 w-8 mb-2" />
              <p className="text-sm">No filters yet</p>
              <p className="text-xs mt-1">Create a filter to automatically sort incoming mail</p>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {rules.map((rule, i) => (
                <div
                  key={rule.id}
                  draggable={rules.length > 1}
                  onDragStart={() => setDragIndex(i)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => handleDrop(i)}
                  onDragEnd={() => setDragIndex(null)}
                  className={`flex items-center justify-between px-4 py-3 hover:bg-muted/30 ${dragIndex === i ? 'opacity-50' : ''}`}
                >
                  {rules.length > 1 && (
                    <Tooltip content="Drag to change priority" delayMs={40}>
                      <span className="mr-1 cursor-grab text-muted-foreground/60 hover:text-muted-foreground active:cursor-grabbing" aria-label="Drag to reorder">
                        <GripVertical className="h-4 w-4" />
                      </span>
                    </Tooltip>
                  )}
                  <Tooltip content={i === 0 ? 'Highest priority — runs first' : `Priority ${i + 1}`} delayMs={40}>
                    <span className="mr-3 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground" aria-label={`Priority ${i + 1}`}>
                      {i + 1}
                    </span>
                  </Tooltip>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-sm truncate">{rule.name}</span>
                      {!rule.enabled && <span className="text-xs text-muted-foreground">(disabled)</span>}
                      {[...new Set(rule.actions.map((action) => missingFrom(action, folders, labels)).filter(Boolean))].map((missing) => (
                        <span key={missing} className="text-xs text-amber-700 dark:text-amber-400">(needs {missing})</span>
                      ))}
                    </div>
                    <p className="text-xs text-muted-foreground mt-1 truncate" title={summarize(rule)}>{summarize(rule)}</p>
                  </div>
                  <div className="flex items-center gap-1 ml-4">
                    <Tooltip content={rule.enabled ? 'Turn off' : 'Turn on'} delayMs={40}>
                      <button type="button" role="switch" aria-checked={rule.enabled} aria-label={`Filter ${rule.name}`}
                        onClick={() => toggleRule(rule)} className="relative inline-flex h-5 w-9 items-center rounded-full transition-colors"
                        // The theme's variables hold bare HSL numbers, no colour until wrapped.
                        style={{ backgroundColor: rule.enabled ? 'hsl(var(--primary))' : 'hsl(var(--muted-foreground) / 0.4)' }}>
                        <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${rule.enabled ? 'translate-x-4' : 'translate-x-1'}`} />
                      </button>
                    </Tooltip>
                    <Tooltip content="Edit" delayMs={40}>
                      <button onClick={() => editRule(rule)} className="p-2 text-muted-foreground hover:text-foreground hover:bg-muted/50 rounded-md" aria-label="Edit filter">
                        <Pencil className="h-4 w-4" />
                      </button>
                    </Tooltip>
                    <Tooltip content="Delete" delayMs={40}>
                      <button onClick={() => deleteRule(rule)} className="p-2 text-muted-foreground hover:text-destructive hover:bg-destructive/10 rounded-md" aria-label="Delete filter">
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </Tooltip>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      )}
    </div>
  );
}
