/**
 * What happens when a setting is chosen on the Settings screen: it is stored at
 * once and whoever acts on it is told. Outside the component, so that every tab
 * and every test goes through the same one step.
 */
import { pushCategoryLabelSetting } from '../../services/agent-settings';
import { useEmailStore } from '../../store/email-store';
import { readAppSettings, replaceUnreadableSettings, saveSettingsPatch } from '../../utils/app-settings';

import { defaultSettings, type AppSettings } from './types';

type SettingKey = keyof AppSettings;

/** Settings the user TYPES. Half a name must not be stored, so these wait for the Save button. */
const TYPED: readonly SettingKey[] = ['profileName', 'profileTitle', 'profileCompany', 'profileEmail', 'profilePhone', 'signatures'];
/** Choices that point at a signature. While a signature is not saved yet they wait with it. */
const SIGNATURE_CHOICES: readonly SettingKey[] = ['defaultSignatureNew', 'defaultSignatureReply', 'accountSignatures'];

/** Whether a changed setting waits for the Save button, given what is waiting already. */
export function waitsForSave(key: SettingKey, waiting: ReadonlySet<SettingKey>): boolean {
  return TYPED.includes(key) || (SIGNATURE_CHOICES.includes(key) && waiting.has('signatures'));
}

const PROFILE: readonly SettingKey[] = ['profileName', 'profileTitle', 'profileCompany'];
const NOTIFICATIONS: readonly SettingKey[] = ['desktopNotifications', 'notificationSound', 'notificationWorkingHours'];
/** What the mail list is drawn from: a change loads the list again. */
const MAIL_LIST: readonly SettingKey[] = ['inboxType', 'inboxSections', 'showImportanceMarkers', 'emailsPerPage'];

/**
 * Store these settings and put them to work. False when they could not be
 * stored; then nothing was told about them either, and the caller says so.
 */
export function storeSettings(patch: Partial<AppSettings>): boolean {
  if (!saveSettingsPatch(patch)) return false;
  putToWork(patch);
  return true;
}

/**
 * Give up settings that cannot be read and go on with the defaults, after the
 * user agreed to it. False when that could not be stored.
 */
export function startFreshSettings(): boolean {
  if (!replaceUnreadableSettings()) return false;
  putToWork(defaultSettings);
  pushCategoryLabelSetting();
  return true;
}

/** Tell whoever acts on these settings that they changed. */
function putToWork(changed: Partial<AppSettings>): void {
  const changes = (keys: readonly SettingKey[]) => keys.some((key) => key in changed);
  const settings = readAppSettings();

  if (changes(MAIL_LIST)) useEmailStore.getState().reloadInboxSettings();

  // The AI writes replies as the user, so main has to know who that is.
  if (changes(PROFILE)) {
    void window.electronAPI?.agent?.setConfig?.({
      userName: settings.profileName || '',
      profileTitle: settings.profileTitle || '',
      profileCompany: settings.profileCompany || '',
    })?.catch(() => { /* best effort: App pushes the profile again at the next launch */ });
  }

  // Main shows the notifications. Accounts and the open folder come from useNotificationBridge.
  if (changes(NOTIFICATIONS)) {
    void window.electronAPI?.notifications?.setConfig?.({
      mode: settings.desktopNotifications,
      sound: settings.notificationSound,
      workingHours: settings.notificationWorkingHours,
    })?.catch(() => { /* best effort: useNotificationBridge pushes it again */ });
  }
}
