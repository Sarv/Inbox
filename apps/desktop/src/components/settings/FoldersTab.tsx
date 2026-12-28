import { Folder as FolderIcon, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { isAccountInbox } from '../../config/account-inbox';
import { isSarvHost, type KnownCategoryRef } from '../../config/folder-mapping';
import { useEmailStore } from '../../store/email-store';

import { groupFolders } from './folder-groups';

interface FolderRow {
  id: string;
  path: string;
  name: string;
  specialUse?: string | null;
  syncEnabled?: boolean;
  syncMode?: 'full' | 'headers' | null;
}

type FolderSyncChoice = 'default' | 'full' | 'headers' | 'off';

/** What is stored, and nothing else: a folder nobody chose for is "Default", which is not "Whole messages". */
const choiceOf = (f: FolderRow): FolderSyncChoice =>
  f.syncEnabled === false ? 'off' : f.syncMode ?? 'default';

const CHOICES: { choice: FolderSyncChoice; label: string; help: string }[] = [
  { choice: 'default', label: 'Default', help: 'New mail is listed first. Its text follows in the background.' },
  { choice: 'full', label: 'Whole messages', help: 'The text is downloaded together with the list.' },
  { choice: 'headers', label: 'Headers only', help: 'Only the sender, subject and date come first. The text is downloaded when you open a mail, or later in the background.' },
  { choice: 'off', label: 'Don’t sync', help: 'No new mail is downloaded for this folder. Your other mail apps may stop showing it too.' },
];

const LOAD_FAILED = 'Your folders could not be loaded.';
const SAVE_FAILED = 'That choice could not be saved. The list shows what is stored.';

/** The Inbox always syncs: "off" is offered there only to leave it, where an older version set it. */
const choicesFor = (f: FolderRow) =>
  CHOICES.filter(({ choice }) => choice !== 'off' || !isAccountInbox(f) || choiceOf(f) === 'off');

/**
 * Per-folder sync control, for the account on screen. One dropdown per folder.
 * "Don't sync" stops syncing AND unsubscribes the mailbox on the server
 * (backend), which is why its text says that other mail apps may hide the folder
 * too. Choices are stored at once and apply on the next sync.
 */
export function FoldersTab() {
  const accountId = useEmailStore((s) => s.activeAccountId);
  const account = useEmailStore((s) => s.accounts.find((a) => a.id === s.activeAccountId));
  const host = account?.imapConfig?.host;
  // null: not loaded, which is not the same as an account without folders.
  const [folders, setFolders] = useState<FolderRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [categories, setCategories] = useState<KnownCategoryRef[]>([]);

  // Only the last list asked for is shown: the account can change while one is on its way.
  const lastLoad = useRef(0);
  const load = useCallback(async (): Promise<void> => {
    const asked = ++lastLoad.current;
    const res = await window.electronAPI.folders.list().catch(() => null);
    if (asked !== lastLoad.current) return;
    if (res?.success && res.data) setFolders(res.data as FolderRow[]);
    else setProblem((shown) => shown ?? LOAD_FAILED); // main logged why
    setLoading(false);
  }, []);
  const loadAgain = useCallback(() => {
    setProblem(null);
    setFolders(null);
    setLoading(true);
    void load();
  }, [load]);
  useEffect(loadAgain, [loadAgain, accountId]);

  // Sarv's server lists the AI categories as ordinary folders: their names tell
  // them apart. Without the names those folders stand under "Your folders".
  useEffect(() => {
    if (!isSarvHost(host)) { setCategories([]); return; }
    let current = true;
    window.electronAPI.ai.getCategoryDefinitions()
      .then((res) => { if (current && res?.success && Array.isArray(res.data)) setCategories(res.data as KnownCategoryRef[]); })
      .catch(() => { /* as above */ });
    return () => { current = false; };
  }, [host]);

  const groups = useMemo(() => groupFolders(folders ?? [], host, categories), [folders, host, categories]);

  const onChange = async (folder: FolderRow, choice: FolderSyncChoice) => {
    const policy = {
      syncEnabled: choice !== 'off',
      syncMode: choice === 'full' || choice === 'headers' ? choice : null,
    };
    // Optimistic: show the choice at once, and what is stored when it was not kept.
    setFolders((prev) => prev?.map((f) => (f.id === folder.id ? { ...f, ...policy } : f)) ?? null);
    setSavingId(folder.id);
    setProblem(null);
    // Main's reason when it gives one ("The Inbox always syncs."), a sentence it wrote itself.
    const refusal = await window.electronAPI.folders.setSyncPolicy(folder.id, policy).then((res) => (res?.success ? null : res?.error || SAVE_FAILED), () => SAVE_FAILED);
    if (refusal) {
      setFolders((prev) => prev?.map((f) => (f.id === folder.id ? folder : f)) ?? null);
      setProblem(refusal);
      await load();
    }
    setSavingId((saving) => (saving === folder.id ? null : saving));
  };

  return (
    <div className="w-full min-w-0">
      <h2 className="text-lg font-semibold mb-1">Folders</h2>
      <p className="text-sm text-muted-foreground mb-3">
        Choose how much of each folder is kept on this computer{account ? <> for <span className="font-medium text-foreground">{account.email}</span></> : null}. A choice counts from the next check for mail on. The Inbox always syncs.
      </p>
      <ul className="mb-4 space-y-1 text-sm text-muted-foreground">
        {CHOICES.map(({ choice, label, help }) => (
          <li key={choice}><span className="font-medium text-foreground">{label}:</span> {help}</li>
        ))}
      </ul>

      {problem && (
        <div role="alert" className="mb-4 flex items-center gap-3 text-sm text-destructive">
          {problem}
          {!folders && (
            <button type="button" onClick={loadAgain} className="px-3 py-1.5 rounded-md border border-border text-foreground hover:bg-accent">Try again</button>
          )}
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground py-6">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading folders…
        </div>
      ) : folders?.length === 0 ? (
        <div className="text-sm text-muted-foreground py-6">No folders found.</div>
      ) : (
        <div className="space-y-6">
          {groups.map((group) => (
            <section key={group.id} aria-label={group.title}>
              <h3 className="text-sm font-semibold mb-2 text-muted-foreground uppercase tracking-wider">{group.title}</h3>
              <div className="border border-border rounded-lg divide-y divide-border">
                {group.folders.map(({ folder: f, label }) => (
                  <div key={f.id} className="flex items-center gap-3 px-3 py-2">
                    <FolderIcon className="h-4 w-4 text-muted-foreground shrink-0" />
                    <span className="flex-1 min-w-0 truncate text-sm" title={f.path}>{label}</span>
                    {savingId === f.id && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
                    <select
                      value={choiceOf(f)}
                      onChange={(e) => void onChange(f, e.target.value as FolderSyncChoice)}
                      className="text-sm rounded-md border border-border bg-background px-2 py-1"
                      aria-label={`Sync setting for ${label}`}
                    >
                      {choicesFor(f).map(({ choice, label: name }) => (
                        <option key={choice} value={choice}>{name}</option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
