import { senderIdentityPolicyFromSettings } from '@sarvinbox/core/sender-identity-policy';
import { useEffect, useState } from 'react';

import { saveCategoryLabelChoice, useCategoryLabelChoice } from '../../services/category-label-choice';
import {
  CRASH_REPORT_DISCLOSURE,
  loadCrashReportChoice,
  saveCrashReportChoice,
  useCrashReportChoice,
} from '../../services/crash-report-choice';
import { requestConfirm } from '../../store/confirm-service';
import { desktopPlatform } from '../../utils/desktop-platform';
import { Tooltip } from '../Tooltip';

import {
  APPLY_LABELS_FAILED,
  MIRROR_CHOICE_NOT_SAVED,
  REMOVE_LABELS_FAILED,
  REMOVE_LABELS_QUESTION,
  describeLabelRemoval,
  describeLabelSync,
} from './category-label-messages';
import { SettingRow, SettingSelect, SettingsSection } from './SettingRow';
import { SignatureSettings } from './SignatureSettings';
import { FAILED_MESSAGE, describeTestNotificationResult } from './test-notification-message';
import { defaultSettings, type SettingsTabProps } from './types';

const PAGE_SIZES = [25, 50, 100].map((value) => ({ value, label: String(value) }));

/** How long Undo stays, in seconds. */
const UNDO_SEND_TIMES = [
  { value: 5, label: '5 seconds' },
  { value: 10, label: '10 seconds' },
  { value: 20, label: '20 seconds' },
  { value: 30, label: '30 seconds' },
  { value: 60, label: '1 minute' },
  { value: 120, label: '2 minutes' },
  { value: 300, label: '5 minutes' },
];

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

interface GeneralTabProps extends SettingsTabProps {
  /** Go to the calendar's own preferences. */
  onOpenCalendarPreferences?: () => void;
}

/** "HH:MM" (24h) time picker built from two clamped <select>s — no infinite
 *  wheel-scroll like the native <input type="time"> picker. */
function TimeSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [h = '09', m = '00'] = (value || '09:00').split(':');
  const pad = (n: number) => String(n).padStart(2, '0');
  const cls = 'px-2 py-1 rounded border border-border bg-background text-sm tabular-nums';
  return (
    <span className="inline-flex items-center gap-1">
      <select className={cls} value={h} onChange={(e) => onChange(`${e.target.value}:${m}`)} aria-label="Hour">
        {Array.from({ length: 24 }, (_, i) => pad(i)).map((hh) => <option key={hh} value={hh}>{hh}</option>)}
      </select>
      <span className="text-muted-foreground">:</span>
      <select className={cls} value={m} onChange={(e) => onChange(`${h}:${e.target.value}`)} aria-label="Minute">
        {Array.from({ length: 60 }, (_, i) => pad(i)).map((mm) => <option key={mm} value={mm}>{mm}</option>)}
      </select>
    </span>
  );
}

export function GeneralTab({ settings, updateSetting, onOpenCalendarPreferences }: GeneralTabProps) {
  // What the three picture checkboxes show is exactly what is pushed to main
  // (bootstrap/app-settings-sync): each on unless explicitly false.
  const identityPolicy = senderIdentityPolicyFromSettings(settings);
  const [labelSync, setLabelSync] = useState<{ busy: boolean; msg: string }>({ busy: false, msg: '' });
  const [testNotifMsg, setTestNotifMsg] = useState<string | null>(null);
  // "Send crash reports" is main's answer, not part of this screen's settings
  // copy (CASA L-8): read on open, written at once on change, and shown from
  // what main saved — a failed write leaves the box as it was, and says so.
  const crashChoice = useCrashReportChoice();
  const [crashError, setCrashError] = useState<string | null>(null);
  useEffect(() => { void loadCrashReportChoice(); }, []);
  const setCrashReports = async (enabled: boolean) => {
    setCrashError(null);
    if (!(await saveCrashReportChoice(enabled))) setCrashError('That preference could not be saved.');
  };

  const sendTestNotification = async () => {
    setTestNotifMsg('Sending…');
    try {
      setTestNotifMsg(describeTestNotificationResult(await window.electronAPI.notifications.test(), desktopPlatform()));
    } catch {
      setTestNotifMsg(FAILED_MESSAGE);
    }
  };
  // Stored and sent to main at once, never part of this screen's unsaved copy.
  const mirror = useCategoryLabelChoice();
  const chooseMirroring = (enabled: boolean, folderMode: 'copy' | 'move'): boolean => {
    const saved = saveCategoryLabelChoice({ enabled, folderMode });
    setLabelSync({ busy: false, msg: saved ? '' : MIRROR_CHOICE_NOT_SAVED });
    return saved;
  };
  const applyLabelsToRecentMail = async () => {
    setLabelSync({ busy: true, msg: 'Labelling recent mail…' });
    try {
      const res = await window.electronAPI.agent.syncCategoryLabels(50);
      setLabelSync({ busy: false, msg: res.success ? describeLabelSync(res.data) : (res.error || APPLY_LABELS_FAILED) });
    } catch {
      setLabelSync({ busy: false, msg: APPLY_LABELS_FAILED });
    }
  };
  const removeAllLabels = async () => {
    if (!await requestConfirm({ title: 'Remove category labels', message: REMOVE_LABELS_QUESTION, confirmLabel: 'Remove labels' })) return;
    // Off, and stored as off, before anything is removed.
    if (!chooseMirroring(false, mirror.folderMode)) return;
    setLabelSync({ busy: true, msg: 'Removing the labels. This can take a few minutes.' });
    try {
      const res = await window.electronAPI.agent.removeCategoryLabels();
      setLabelSync({ busy: false, msg: res.success ? describeLabelRemoval(res.data) : (res.error || REMOVE_LABELS_FAILED) });
    } catch {
      setLabelSync({ busy: false, msg: REMOVE_LABELS_FAILED });
    }
  };
  // When the sound may play. Notifications show at any time.
  const hours = { ...defaultSettings.notificationWorkingHours, ...settings.notificationWorkingHours };
  const setHours = (patch: Partial<typeof hours>) => updateSetting('notificationWorkingHours', { ...hours, ...patch });
  const toggleDay = (day: number) =>
    setHours({ days: hours.days.includes(day) ? hours.days.filter((d) => d !== day) : [...hours.days, day].sort((a, b) => a - b) });

  return (
    <div className="w-full min-w-0 space-y-6">
      <SettingsSection title="Reading">
        <SettingRow
          title="Mark mail as read when I open it"
          help="Off: mail you open stays unread, here and on the mail server, until you mark it read yourself."
        >
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.markReadOnOpen}
              onChange={(e) => updateSetting('markReadOnOpen', e.target.checked)}
              className="w-4 h-4 rounded"
            />
            <span className="text-sm">Mark as read</span>
          </label>
        </SettingRow>

        <SettingRow
          title="Emails per page"
          help="In your own folders and labels, in search and AI categories, and in an inbox of the type Default. An inbox with sections has a number for each section instead, on the Inbox tab. Lists such as Sent and All Email have a fixed number."
        >
          <SettingSelect label="Emails per page" value={settings.emailsPerPage} options={PAGE_SIZES} onChange={(value) => updateSetting('emailsPerPage', value)} />
        </SettingRow>
      </SettingsSection>

      <SettingsSection title="Writing">
        <SettingRow title="Undo send" help="How long you can still take a message back after you press Send.">
          <SettingSelect label="Undo send" value={settings.undoSendDelay} options={UNDO_SEND_TIMES} onChange={(value) => updateSetting('undoSendDelay', value)} />
        </SettingRow>

        <SettingRow title="Default reply behavior" help="Whom the r key answers: the sender, or everyone. Shift+R does the same in a window. The a key and the Reply and Reply all buttons do not change.">
          <div className="flex gap-4">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                checked={settings.defaultReplyBehavior === 'reply'}
                onChange={() => updateSetting('defaultReplyBehavior', 'reply')}
                className="w-4 h-4"
              />
              <span className="text-sm">Reply</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                checked={settings.defaultReplyBehavior === 'replyAll'}
                onChange={() => updateSetting('defaultReplyBehavior', 'replyAll')}
                className="w-4 h-4"
              />
              <span className="text-sm">Reply all</span>
            </label>
          </div>
        </SettingRow>

        <SettingRow title="Missing attachment warning" help="Ask before sending a message that mentions an attachment but has none.">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.attachmentReminder}
              onChange={(e) => updateSetting('attachmentReminder', e.target.checked)}
              className="w-4 h-4 rounded"
            />
            <span className="text-sm">Warn me</span>
          </label>
        </SettingRow>
      </SettingsSection>

      <SettingsSection title="Notifications">
        <SettingRow
          title="New mail"
          help="Which new mail shows a notification on your desktop. To turn them off for one account only, open that account under Accounts."
          alignTop
        >
          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                checked={settings.desktopNotifications === 'all'}
                onChange={() => updateSetting('desktopNotifications', 'all')}
                className="w-4 h-4"
              />
              <span className="text-sm">All new emails</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                checked={settings.desktopNotifications === 'important'}
                onChange={() => updateSetting('desktopNotifications', 'important')}
                className="w-4 h-4"
              />
              <span className="text-sm">Important only</span>
            </label>
            <p className="pl-6 -mt-1 max-w-xs text-xs text-muted-foreground">Mail the AI does not sort (AI off, or a filter that skips it) notifies you too, if it is unread in your Inbox.</p>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                checked={settings.desktopNotifications === 'off'}
                onChange={() => updateSetting('desktopNotifications', 'off')}
                className="w-4 h-4"
              />
              <span className="text-sm">Off</span>
            </label>
          </div>
        </SettingRow>

        <SettingRow title="Notification sound" help="Play a sound with each notification.">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.notificationSound}
              onChange={(e) => updateSetting('notificationSound', e.target.checked)}
              className="w-4 h-4 rounded"
            />
            <span className="text-sm">Play a sound</span>
          </label>
        </SettingRow>

        <SettingRow title="Working hours" help="Play the sound only on these days and between these times. Outside them, notifications show without a sound.">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={hours.enabled}
              onChange={(e) => setHours({ enabled: e.target.checked })}
              className="w-4 h-4 rounded"
            />
            <span className="text-sm">Use working hours</span>
          </label>
        </SettingRow>
        {hours.enabled && (
          <div className="mb-3 flex flex-col gap-3">
            <div className="flex items-center gap-1.5">
              {DAYS.map((name, day) => (
                <Tooltip key={name} content={name} delayMs={40}>
                  <button
                    type="button"
                    aria-label={name}
                    aria-pressed={hours.days.includes(day)}
                    onClick={() => toggleDay(day)}
                    className={`w-9 h-8 rounded text-xs font-medium transition-colors ${
                      hours.days.includes(day)
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-muted text-muted-foreground hover:bg-accent'
                    }`}
                  >
                    {name[0]}
                  </button>
                </Tooltip>
              ))}
            </div>
            <div className="flex items-center gap-2 text-sm">
              <span className="text-muted-foreground">From</span>
              <TimeSelect value={hours.start} onChange={(start) => setHours({ start })} />
              <span className="text-muted-foreground">to</span>
              <TimeSelect value={hours.end} onChange={(end) => setHours({ end })} />
            </div>
          </div>
        )}

        <SettingRow
          title="Test notification"
          help={<>Show a sample notification now, to see that they reach you.{testNotifMsg && <span role="status" className="mt-1 block text-xs">{testNotifMsg}</span>}</>}
        >
          <button
            type="button"
            onClick={sendTestNotification}
            className="px-3 py-1.5 text-sm rounded-md border border-input hover:bg-accent transition-colors whitespace-nowrap"
          >
            Send test
          </button>
        </SettingRow>
      </SettingsSection>

      {/* Signature — multiple named signatures + per-context defaults */}
      <div className="border-b border-border">
        <SignatureSettings settings={settings} updateSetting={updateSetting} />
      </div>

      <SettingsSection title="Pictures beside sender names">
        <div className="space-y-3">
          <PictureChoice
            label="Company logos and verified tick"
            help="The logo a company publishes for its mail. The blue tick means that the logo was checked. A mail that may be forged gets neither."
            checked={identityPolicy.logos}
            onChange={(on) => updateSetting('senderLogos', on)}
          />
          <PictureChoice
            label="Website icons"
            help="The small icon of the sender’s website, for a sender without a photo or a logo."
            checked={identityPolicy.favicons}
            onChange={(on) => updateSetting('senderFavicons', on)}
          />
          <PictureChoice
            label="Contact photos from Gravatar"
            help="Contact photos from Gravatar are off until you turn them on: to find a photo, the app sends that service a hash of each contact’s address, which Gravatar can match to the address."
            checked={identityPolicy.gravatar}
            onChange={(on) => updateSetting('contactGravatar', on)}
          />
        </div>
        <p className="mt-3 text-sm text-muted-foreground">
          Logos and icons are looked up once for each sender’s company, never each time you open a message.
        </p>
      </SettingsSection>

      <SettingsSection title="More">
        <SettingRow
          title="Mirror AI categories to my mailbox"
          help={<>See your AI categories in your other mail apps too: as labels in Gmail and Sarv accounts, and as folders under <span className="font-medium">Sarv Inbox</span> everywhere else.</>}
          alignTop
        >
          <div className="flex flex-col items-end gap-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={mirror.enabled}
                disabled={labelSync.busy}
                onChange={(e) => chooseMirroring(e.target.checked, mirror.folderMode)}
                className="w-4 h-4"
              />
              <span className="text-sm">Enabled</span>
            </label>
            {mirror.enabled && !mirror.aiAssist && (
              <span className="text-xs text-muted-foreground text-right max-w-[16rem]">
                Nothing is mirrored while AI Assist is off.
              </span>
            )}
            {mirror.enabled && (
              <select
                value={mirror.folderMode}
                disabled={labelSync.busy}
                onChange={(e) => chooseMirroring(true, e.target.value as 'copy' | 'move')}
                className="text-sm border border-border rounded-md px-2 py-1 bg-background"
                aria-label="How to file mail on providers without labels"
              >
                <option value="copy">In folders: keep the mail in the Inbox, add a copy</option>
                <option value="move">In folders: move the mail out of the Inbox</option>
              </select>
            )}
            <div className="flex items-center gap-2">
              {mirror.enabled && mirror.aiAssist && (
                <button
                  onClick={applyLabelsToRecentMail}
                  disabled={labelSync.busy}
                  className="text-xs px-3 py-1.5 border border-border rounded-md hover:bg-muted/50 disabled:opacity-50"
                >
                  Apply to recent mail
                </button>
              )}
              {/* Always there: labels made earlier stay on the server after mirroring is off. */}
              <button
                onClick={removeAllLabels}
                disabled={labelSync.busy}
                className="text-xs px-3 py-1.5 border border-border text-destructive rounded-md hover:bg-destructive/10 disabled:opacity-50"
              >
                Remove labels and stop mirroring
              </button>
            </div>
            {labelSync.msg && (
              <span role="status" className="text-xs text-muted-foreground text-right whitespace-pre-line max-w-[20rem]">{labelSync.msg}</span>
            )}
          </div>
        </SettingRow>

        <SettingRow title="Keyboard shortcuts" help="Use keyboard shortcuts for common actions.">
          <div className="flex gap-4">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                checked={settings.keyboardShortcuts}
                onChange={() => updateSetting('keyboardShortcuts', true)}
                className="w-4 h-4"
              />
              <span className="text-sm">On</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                checked={!settings.keyboardShortcuts}
                onChange={() => updateSetting('keyboardShortcuts', false)}
                className="w-4 h-4"
              />
              <span className="text-sm">Off</span>
            </label>
          </div>
        </SettingRow>

        {onOpenCalendarPreferences && (
          <SettingRow title="Calendar" help="Time zone, working days, reminders and meeting times are set in the calendar itself.">
            <button
              type="button"
              onClick={onOpenCalendarPreferences}
              className="px-3 py-1.5 text-sm rounded-md border border-input hover:bg-accent transition-colors whitespace-nowrap"
            >
              Open calendar preferences
            </button>
          </SettingRow>
        )}

        <SettingRow title="Send crash reports" help={<>Off until you turn it on. {CRASH_REPORT_DISCLOSURE}</>} alignTop>
          <div className="flex flex-col items-end gap-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={crashChoice === 'yes'}
                onChange={(e) => void setCrashReports(e.target.checked)}
                className="w-4 h-4"
              />
              <span className="text-sm whitespace-nowrap">Send crash reports</span>
            </label>
            {crashError && <p role="alert" className="text-sm text-destructive">{crashError}</p>}
          </div>
        </SettingRow>
      </SettingsSection>
    </div>
  );
}

/** One source of pictures, with what it does under its name. */
function PictureChoice({ label, help, checked, onChange }: { label: string; help: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <div>
      <label className="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="w-4 h-4" />
        <span className="font-medium">{label}</span>
      </label>
      <p className="ml-6 max-w-2xl text-sm text-muted-foreground">{help}</p>
    </div>
  );
}
