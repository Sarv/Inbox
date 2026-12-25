import { Save } from 'lucide-react';
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';

import { useMountedTimeout } from '../../hooks/useMountedTimeout';
import { useSettingsTab } from '../../hooks/useUnsavedText';
import { requestConfirm } from '../../store/confirm-service';
import { canReadSettings, readAppSettings } from '../../utils/app-settings';
import { migrateSignatures } from '../../utils/signatures';

import { AccountsTab } from './AccountsTab';
import { AdvancedTab } from './AdvancedTab';
import { AppearanceTab } from './AppearanceTab';
import { EncryptionTab } from './EncryptionTab';
import { FiltersTab } from './FiltersTab';
import { FoldersTab } from './FoldersTab';
import { GeneralTab } from './GeneralTab';
import { InboxTab } from './InboxTab';
import { KeyboardShortcutsTab } from './KeyboardShortcutsTab';
import { startFreshSettings, storeSettings, waitsForSave } from './store-settings';
import type { AppSettings, SettingsTab, SettingsTabProps, UpdateSettings } from './types';

const tabs: { id: SettingsTab; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'inbox', label: 'Inbox' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'folders', label: 'Folders' },
  { id: 'filters', label: 'Filters and Blocked' },
  { id: 'encryption', label: 'Encryption' },
  { id: 'advanced', label: 'Advanced' },
  { id: 'keyboard-shortcuts', label: 'Keyboard Shortcuts' },
];

/** What the header says about the last change. */
type SaveState = 'saved' | 'failed' | null;

/** The settings as stored, with a signature from before there could be several. */
const loadSettings = (): AppSettings => {
  const stored = readAppSettings();
  return { ...stored, ...migrateSignatures(stored) };
};

interface SettingsProps {
  initialTab?: SettingsTab;
  /** Goes up with every link to a tab, so that a link works while this screen is open too. */
  tabRequestId?: number;
  openAddAccount?: boolean;
  addAgainId?: string;
  onAddAccountConsumed?: () => void;
  onAccountAdded?: () => void;
  onAddAccountCancelled?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenCalendarPreferences?: () => void;
}

/**
 * A choice is stored the moment it is made. Text the user types (their name,
 * signatures) waits for "Save Changes", which shows only while there is some.
 */
export function Settings({ initialTab, tabRequestId, openAddAccount, addAgainId, onAddAccountConsumed, onAccountAdded, onAddAccountCancelled, onDirtyChange, onOpenCalendarPreferences }: SettingsProps = {}) {
  const [activeTab, setActiveTab] = useSettingsTab<SettingsTab>(initialTab ?? 'general');
  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  const [saveState, setSaveState] = useState<SaveState>(null);
  // Stored settings that cannot be read are never written over by a choice, so
  // no choice can be kept until the user agrees to start fresh.
  const [unreadable, setUnreadable] = useState(() => !canReadSettings());
  // Typed and not saved yet. A ref beside the state: "Create signature" changes
  // three settings in one click, and the later ones depend on the first.
  const waiting = useRef<ReadonlySet<keyof AppSettings>>(new Set());
  const [hasUnsavedText, setHasUnsavedText] = useState(false);

  // A link can ask for a tab while this screen is open. Without one (the gear) the tab stays.
  // When the user keeps the tab for the text in it, the add-account form does not wait for the next visit.
  const addAccountRefused = useEffectEvent(() => onAddAccountConsumed?.());
  useEffect(() => {
    if (initialTab) setActiveTab(initialTab, () => addAccountRefused());
  }, [initialTab, tabRequestId, setActiveTab]);

  // Report unsaved text up so navigating away can ask first. Reset to "clean"
  // on unmount: a torn-down Settings screen has nothing to save.
  useEffect(() => {
    onDirtyChange?.(hasUnsavedText);
  }, [hasUnsavedText, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const later = useMountedTimeout();
  const lastNote = useRef(0);
  const report = useCallback((state: SaveState) => {
    setSaveState(state);
    if (state === 'failed') setUnreadable(!canReadSettings());
    const note = ++lastNote.current;
    if (state === 'saved') later(() => { if (note === lastNote.current) setSaveState(null); }, 2000);
  }, [later]);

  const updateSettings: UpdateSettings = useCallback((patch) => {
    const entries = Object.entries(patch) as [keyof AppSettings, never][];
    const text = entries.filter(([key]) => waitsForSave(key, waiting.current));
    const now = entries.filter((entry) => !text.includes(entry));
    if (text.length > 0) {
      waiting.current = new Set([...waiting.current, ...text.map(([key]) => key)]);
      setHasUnsavedText(true);
      report(null);
    }
    let shown = patch;
    if (now.length > 0) {
      const stored = storeSettings(Object.fromEntries(now));
      report(stored ? 'saved' : 'failed');
      // Not stored: the control goes on showing what is.
      if (!stored) shown = Object.fromEntries(text);
    }
    setSettings((previous) => ({ ...previous, ...shown }));
  }, [report]);
  const updateSetting: SettingsTabProps['updateSetting'] = useCallback((key, value) => updateSettings({ [key]: value }), [updateSettings]);

  const saveText = () => {
    const stored = storeSettings(Object.fromEntries([...waiting.current].map((key) => [key, settings[key]])));
    report(stored ? 'saved' : 'failed');
    if (!stored) return; // still unsaved, still on screen
    waiting.current = new Set();
    setHasUnsavedText(false);
  };

  const startFresh = async () => {
    const agreed = await requestConfirm({
      title: 'Start with fresh settings?',
      message: 'Your choices in Settings, the image and blocklist choices under Security, your name and your signatures go back to how they were when Sarv Inbox was new. Your accounts, mail, labels and filters stay.',
      confirmLabel: 'Start fresh',
      cancelLabel: 'Cancel',
    });
    if (!agreed) return;
    const stored = startFreshSettings();
    report(stored ? 'saved' : 'failed');
    if (!stored) return;
    setUnreadable(false);
    // Text typed meanwhile stays, and can be saved now.
    setSettings((previous) => ({ ...loadSettings(), ...Object.fromEntries([...waiting.current].map((key) => [key, previous[key]])) }));
  };

  return (
    <div className="flex-1 min-w-0 w-full h-full overflow-hidden bg-background">
      <div className="min-w-0 h-full flex flex-col">
        {/* Header */}
        <div className="px-6 py-4 border-b border-border flex items-center justify-between">
          <h1 className="text-2xl font-semibold">Settings</h1>
          <div className="flex items-center gap-3">
            {/* Always there, so that a screen reader hears the note when it comes. */}
            <span role="status" className="text-sm text-green-700 dark:text-green-400">{saveState === 'saved' ? 'Saved' : ''}</span>
            {saveState === 'failed' && (
              <span role="alert" className="text-sm text-destructive">This change could not be saved.{unreadable ? '' : ' Restart Sarv Inbox and try again.'}</span>
            )}
            {hasUnsavedText && (
              <button
                onClick={saveText}
                className="flex items-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-colors bg-primary text-primary-foreground hover:bg-primary/90"
              >
                <Save className="h-4 w-4" />
                Save Changes
              </button>
            )}
          </div>
        </div>

        {unreadable && (
          <div role="alert" className="px-6 py-3 border-b border-border bg-destructive/10 flex items-center justify-between gap-4 text-sm">
            <span>Your saved settings are damaged and cannot be read. Sarv Inbox uses its standard settings for now, and nothing you change here can be saved.</span>
            <button type="button" onClick={() => void startFresh()} className="px-3 py-1.5 rounded-md border border-border bg-background whitespace-nowrap hover:bg-accent">
              Start with fresh settings
            </button>
          </div>
        )}

        {/* Tabs */}
        <div className="px-6 border-b border-border">
          <div className="flex gap-1 overflow-x-auto">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`px-4 py-3 text-sm font-medium whitespace-nowrap border-b-2 transition-colors ${
                  activeTab === tab.id
                    ? 'border-primary text-primary'
                    : 'border-transparent text-muted-foreground hover:text-foreground hover:border-border'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Content. A new box for each tab, so that each opens at its top. */}
        <div key={activeTab} className="flex-1 min-w-0 overflow-y-auto px-6 py-6">
          <div className="w-full min-w-0">
            {activeTab === 'general' && <GeneralTab settings={settings} updateSetting={updateSetting} onOpenCalendarPreferences={onOpenCalendarPreferences} />}
            {activeTab === 'appearance' && <AppearanceTab />}
            {activeTab === 'inbox' && <InboxTab settings={settings} updateSetting={updateSetting} updateSettings={updateSettings} />}
            {activeTab === 'accounts' && <AccountsTab settings={settings} updateSetting={updateSetting} openAddAccount={openAddAccount} addAgainId={addAgainId} onAddAccountConsumed={onAddAccountConsumed} onAccountAdded={onAccountAdded} onAddAccountCancelled={onAddAccountCancelled} />}
            {activeTab === 'folders' && <FoldersTab />}
            {activeTab === 'filters' && <FiltersTab />}
            {activeTab === 'encryption' && <EncryptionTab settings={settings} updateSetting={updateSetting} />}
            {activeTab === 'advanced' && <AdvancedTab settings={settings} updateSetting={updateSetting} />}
            {activeTab === 'keyboard-shortcuts' && <KeyboardShortcutsTab settings={settings} updateSetting={updateSetting} />}
          </div>
        </div>
      </div>
    </div>
  );
}
