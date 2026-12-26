import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { Loader2, GitMerge, HardDrive } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { useEmailStore } from '../../store/email-store';
import { useConfirm } from '../ConfirmDialog';
import { formatBytes } from '../quota-format';

import { summariseCompaction } from './compaction-summary';
import { EraseLocalDataSection } from './EraseLocalDataSection';
import { SettingRow, SettingSelect, SettingsSection } from './SettingRow';
import { defaultSettings, type SettingsTabProps } from './types';
import { UpdatesSection } from './UpdatesSection';

/** How much mail is fetched first. The mark follows the real default. */
const firstFetchOptions = (byDefault: number) =>
  [100, 250, 500, 1000, 2500, 5000].map((value) => ({ value, label: `${value.toLocaleString()}${value === byDefault ? ' (Default)' : ''}` }));

interface AccountStorageUsage {
  accountId: string;
  email: string;
  host: string;
  fileBytes: number;
  freeBytes: number;
  liveBytes: number;
  freeRatio: number;
  /**
   * Set by the main process: enough wasted space, in both share and absolute
   * terms, for a rebuild to earn the minutes it costs. The button follows this
   * rather than "any free bytes at all" — see the note rendered beside it.
   */
  worthwhile: boolean;
}

const log = createLogger('AdvancedTab');

const RETHREAD_FAILED = 'Your emails could not be grouped. Try again in a moment.';
const COMPRESS_FAILED = 'The mailbox could not be compressed. Your mail is as it was. Try again in a moment.';

type NoticeTone = 'success' | 'warning';

const NOTICE_STYLES: Record<NoticeTone, string> = {
  success:
    'border-green-200 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-900/20 dark:text-green-200',
  warning:
    'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200',
};

export function AdvancedTab({ settings, updateSetting }: SettingsTabProps) {
  const { confirm, confirmDialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // 'unreadable': the sizes could not be read, which is not "there is no mail".
  const [usage, setUsage] = useState<AccountStorageUsage[] | 'unreadable' | null>(null);
  const [compacting, setCompacting] = useState<string | null>(null);
  const [storageNotice, setStorageNotice] = useState<{ text: string; tone: NoticeTone } | null>(null);

  const loadUsage = useCallback(async () => {
    try {
      const result = await window.electronAPI.storage.getUsage();
      setUsage(result.success ? (result.data ?? []) : 'unreadable');
    } catch {
      setUsage('unreadable'); // main logged why; the rest of the tab still works
    }
  }, []);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  const handleRethread = async () => {
    setBusy(true);
    setNotice(null);
    try {
      // Dry run first to preview how many emails would be regrouped.
      const dry = await window.electronAPI.emails.repairThreading({ dryRun: true });
      if (!dry.success || !dry.data) {
        setNotice(dry.error ?? RETHREAD_FAILED);
        return;
      }
      const n = dry.data.emailsRetargeted ?? 0;
      if (n === 0) {
        setNotice('Your emails are already grouped into conversations. There is nothing to do.');
        return;
      }
      const ok = await confirm({
        title: 'Group emails into conversations',
        message: `${n} email${n === 1 ? '' : 's'} will be grouped into conversations with other emails that share the same subject and sender. This cannot be undone. Continue?`,
        confirmLabel: 'Group',
        destructive: false,
      });
      if (!ok) return;

      const applied = await window.electronAPI.emails.repairThreading({ dryRun: false });
      if (applied.success) {
        setNotice(`${applied.data?.emailsRetargeted ?? n} emails grouped. Reloading…`);
        setTimeout(() => window.location.reload(), 1200);
      } else {
        setNotice(applied.error ?? RETHREAD_FAILED);
      }
    } catch (error) {
      log.error('Grouping existing emails failed', errorDiagnostic(error));
      setNotice(RETHREAD_FAILED);
    } finally {
      setBusy(false);
    }
  };

  const handleCompact = async (account: AccountStorageUsage) => {
    setStorageNotice(null);

    const ok = await confirm({
      title: 'Compress mailbox',
      message:
        // Name the host here too. One address can be configured on two servers,
        // and confirming a ten-minute rebuild of the wrong database because both
        // rows read the same email is exactly the mistake this prevents.
        `Rebuild the mailbox file for ${account.email}` +
        `${account.host ? ` on ${account.host}` : ''}, reclaiming about ` +
        `${formatBytes(account.freeBytes)} of disk space.\n\n` +
        // "Compress" is a word people associate with lossy formats and with
        // things that have to be un-done before they can be used again. Say
        // plainly that neither is true here, BEFORE they commit to it.
        `Your mail is not touched. Nothing is deleted, shortened or moved to the ` +
        `server, and no attachment quality is reduced — every message, flag and ` +
        `label stays exactly as it is. All that changes is the empty space left ` +
        `behind by mail you deleted earlier, which goes back to your disk instead ` +
        `of being kept in the file.\n\n` +
        `It can take several minutes on a large mailbox. Mail sync for this account ` +
        `pauses until it finishes, and the app may be briefly unresponsive. ` +
        `Keep the app open until it completes — if it is interrupted, the original ` +
        `file is left untouched and you can simply run it again.`,
      confirmLabel: 'Compress',
      destructive: false,
    });
    if (!ok) return;

    setCompacting(account.accountId);
    try {
      const result = await window.electronAPI.storage.compact(account.accountId);
      if (result.success && result.data) {
        setStorageNotice(summariseCompaction(result.data));
      } else {
        setStorageNotice({ text: result.error ?? COMPRESS_FAILED, tone: 'warning' });
      }
    } catch (error) {
      log.error('Compressing a mailbox failed', errorDiagnostic(error));
      setStorageNotice({ text: COMPRESS_FAILED, tone: 'warning' });
    } finally {
      setCompacting(null);
      // The mailbox was closed for this, and its connection with it, also when it
      // failed. For the account that is open the next regular check would connect
      // again only a minute or two later, and new mail waited that long.
      const store = useEmailStore.getState();
      if (store.activeAccountId === account.accountId) void store.ensureConnectionAndSync();
      // Re-read the sizes either way: on success to show the new figures, on
      // failure so the panel isn't left showing a number the user just acted on.
      await loadUsage();
    }
  };

  return (
    <div className="w-full min-w-0 space-y-6">
      {confirmDialog}

      <UpdatesSection />

      <SettingsSection title="Downloading mail">
        <p className="text-sm text-muted-foreground">
          These numbers decide what is fetched first, not what you keep. Older mail follows in the background.
        </p>
        <SettingRow title="Emails fetched first in each folder" help="A small number shows a folder sooner on a slow connection.">
          <SettingSelect
            label="Emails fetched first in each folder"
            value={settings.maxEmailsPerFolder}
            options={firstFetchOptions(defaultSettings.maxEmailsPerFolder)}
            onChange={(value) => updateSetting('maxEmailsPerFolder', value)}
          />
        </SettingRow>
        <SettingRow title="Full messages fetched first" help="For this many of the latest emails the whole text is fetched at once, so that you can read and search them right away.">
          <SettingSelect
            label="Full messages fetched first"
            value={settings.bodyDownloadLimit}
            options={firstFetchOptions(defaultSettings.bodyDownloadLimit)}
            onChange={(value) => updateSetting('bodyDownloadLimit', value)}
          />
        </SettingRow>
      </SettingsSection>

      <div className="border-b border-border pb-6">
        <h3 className="text-sm font-semibold mb-4 text-muted-foreground uppercase tracking-wider">
          Storage
        </h3>
        <p className="text-sm text-muted-foreground mb-3">
          Each account keeps its mail in one file on this computer. When you delete mail, the file does
          not get smaller: the empty space is kept for new mail. Compressing gives it back to your disk.
        </p>
        {/* The single most important sentence in this section. "Compress" reads
            to most people as a lossy or archiving operation, and this is the
            place to say — before they click anything — that it is neither. */}
        <p className="text-sm text-muted-foreground mb-3">
          <span className="font-medium text-foreground">Your mail is not touched.</span> Nothing is
          deleted, shortened or moved, and attachments keep their quality. The new file is checked
          before it replaces the old one.
        </p>
        <p className="text-sm text-muted-foreground mb-4">
          It can take several minutes, and new mail for that account waits until it is done. You can
          press the button once there is enough empty space to be worth it.
        </p>

        {storageNotice && (
          <div
            className={`mb-4 rounded-md border px-3 py-2 text-sm ${NOTICE_STYLES[storageNotice.tone]}`}
          >
            {storageNotice.text}
          </div>
        )}

        {usage === null ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Checking the size of your mail…
          </div>
        ) : usage === 'unreadable' ? (
          <p className="text-sm text-muted-foreground">The size of your mail could not be measured just now.</p>
        ) : usage.length === 0 ? (
          <p className="text-sm text-muted-foreground">There is no mail on this computer to compress.</p>
        ) : (
          <div className="space-y-3">
            {usage.map((account) => (
              <div
                key={account.accountId}
                className="flex items-center justify-between gap-4 rounded-md border border-border px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">
                    {account.email}
                    {/* The same address can be configured on two servers, so the
                        host is the only thing telling these rows apart. */}
                    {account.host && (
                      <span className="ml-2 font-normal text-muted-foreground">{account.host}</span>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {formatBytes(account.fileBytes)} on disk
                    {account.freeBytes > 0 ? (
                      <> · {formatBytes(account.freeBytes)} empty ({Math.round(account.freeRatio * 100)}%)</>
                    ) : (
                      <> · no empty space</>
                    )}
                  </div>
                  {/* Say WHY the button is dead. A greyed control with no reason
                      reads as broken, and the honest reason is reassuring: this
                      database is fine. */}
                  {!account.worthwhile && (
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      Nothing worth compressing yet. New mail will fill the empty space.
                    </div>
                  )}
                </div>
                <button
                  onClick={() => handleCompact(account)}
                  // Gated on `worthwhile`, not on "any free bytes": a rebuild is
                  // minutes of full-file rewrite under an exclusive lock, and
                  // spending that to reclaim 1% is a worse deal than leaving the
                  // pages for SQLite to reuse on the next writes.
                  disabled={compacting !== null || !account.worthwhile}
                  className="flex shrink-0 items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md text-sm font-medium hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {compacting === account.accountId ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <HardDrive className="h-4 w-4" />
                  )}
                  {compacting === account.accountId ? 'Compressing…' : 'Compress'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="border-b border-border pb-6">
        <h3 className="text-sm font-semibold mb-4 text-muted-foreground uppercase tracking-wider">
          Conversations
        </h3>
        <p className="text-sm text-muted-foreground mb-4">
          New mail is grouped into conversations by itself. Use this once if older emails with the same
          subject and sender still show one by one.
        </p>

        {notice && (
          <div className="mb-4 rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800 dark:border-green-800 dark:bg-green-900/20 dark:text-green-200">
            {notice}
          </div>
        )}

        <button
          onClick={handleRethread}
          disabled={busy}
          className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md text-sm font-medium hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <GitMerge className="h-4 w-4" />}
          Group older emails
        </button>
      </div>
      <EraseLocalDataSection />
    </div>
  );
}
