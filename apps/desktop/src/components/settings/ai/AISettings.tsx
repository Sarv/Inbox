import { Save } from 'lucide-react';
import { useState, useEffect, useCallback } from 'react';

import { useHasNoAccount } from '../../../hooks/useHasNoAccount';
import { useSettingsTab } from '../../../hooks/useUnsavedText';
import { AIProvider, loadAISettings } from '../../../services/ai-service';
import { useEmailStore } from '../../../store/email-store';
import { readAppSettings, saveSettingsFromScreen } from '../../../utils/app-settings';
import { AgentDashboard } from '../../agent/AgentDashboard';
import { AIBoxDashboard } from '../../aibox/AIBoxDashboard';
import { NoAccountEmptyState } from '../../NoAccountEmptyState';
import { type AppSettings, defaultSettings } from '../types';

import { AgentTab } from './AgentTab';
import { CategorizationTab, type PromptDrafts } from './CategorizationTab';
import { saveCategoryPrompt } from './category-changes';
import { ConversationTab } from './ConversationTab';
import { ProvidersTab } from './ProvidersTab';

type AISettingsTab = 'dashboard' | 'providers' | 'categorization' | 'conversation' | 'agent';

const tabs: { id: AISettingsTab; label: string }[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'providers', label: 'Providers' },
  { id: 'categorization', label: 'Categorization' },
  { id: 'conversation', label: 'Conversation Mode' },
  { id: 'agent', label: 'Email Agent' },
];

interface AISettingsProps {
  initialTab?: AISettingsTab;
  tabRequestId?: number;
  onDirtyChange?: (dirty: boolean) => void;
  onNavigateToCategory?: (category: string) => void;
  onNavigateToEmail?: (emailId: string) => void;
  onNavigateToContacts?: () => void;
}

export function AISettings({ initialTab, tabRequestId, onDirtyChange, onNavigateToCategory, onNavigateToEmail, onNavigateToContacts }: AISettingsProps = {}) {
  const [activeTab, setActiveTab] = useSettingsTab<AISettingsTab>(initialTab ?? 'dashboard');
  const [settings, setSettings] = useState<AppSettings>(defaultSettings);
  const [settingsChanged, setSettingsChanged] = useState(false);
  const [promptDrafts, setPromptDrafts] = useState<PromptDrafts>({});
  // Prompts stored by the button up here: the tab, which shows the stored ones, reads them again.
  const [promptsSavedHere, setPromptsSavedHere] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const hasChanges = settingsChanged || Object.keys(promptDrafts).length > 0;
  const [saved, setSaved] = useState(false);
  const [aiProviders, setAiProviders] = useState<AIProvider[]>([]);
  const hasNoAccount = useHasNoAccount();

  // A provider warning can deep-link here while this page is already open.
  useEffect(() => {
    setActiveTab(initialTab ?? 'dashboard');
  }, [initialTab, tabRequestId, setActiveTab]);

  // Report unsaved-changes state up so navigating away can prompt to discard.
  useEffect(() => {
    onDirtyChange?.(hasChanges);
  }, [hasChanges, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // Load settings from localStorage
  useEffect(() => {
    setSettings(readAppSettings());
  }, []);

  // Load AI providers on mount
  useEffect(() => {
    const aiSettings = loadAISettings();
    setAiProviders(aiSettings.providers);
  }, []);

  const updateSetting = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    setSettings(prev => ({ ...prev, [key]: value }));
    setSettingsChanged(true);
    setSaved(false);
  };

  const setPromptDraft = useCallback((slug: string, prompt: string | undefined) => {
    setPromptDrafts(({ [slug]: _old, ...rest }) => (prompt === undefined ? rest : { ...rest, [slug]: prompt }));
    setSaved(false);
    setSaveError(null);
  }, []);

  /** Store one changed prompt; what was typed since then stays unsaved. The sentence to show when it failed. */
  const savePrompt = async (slug: string): Promise<string | undefined> => {
    const prompt = promptDrafts[slug];
    const failed = await saveCategoryPrompt(slug, prompt);
    if (failed === undefined) setPromptDrafts(({ [slug]: now, ...rest }) => (now === prompt ? rest : { ...rest, [slug]: now }));
    return failed;
  };

  const saveSettings = async () => {
    // Never writes back a stale copy of a setting another screen owns (the
    // remote-image mode, the blocklists).
    if (settingsChanged) saveSettingsFromScreen(settings);
    setSettingsChanged(false);
    // A prompt that was not stored stays on the page, unsaved.
    let failed: string | undefined;
    const slugs = Object.keys(promptDrafts);
    for (const slug of slugs) failed = (await savePrompt(slug)) ?? failed;
    if (slugs.length) setPromptsSavedHere((count) => count + 1);
    if (failed !== undefined) { setSaveError(failed); return; }
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);

    useEmailStore.getState().reloadInboxSettings();
  };

  return (
    <div className="flex-1 min-h-0 min-w-0 w-full h-full overflow-hidden bg-background">
      <div className="min-h-0 min-w-0 h-full flex flex-col">
        {/* Header */}
        <div className="shrink-0 px-6 py-4 border-b border-border flex items-center justify-between">
          <h1 className="text-2xl font-semibold">AI</h1>
          {/* The header Save button only drives the Categorization tab (the one
              wired to updateSetting/localStorage). Every other tab self-saves
              (Providers persists immediately, Agent has per-prompt saves, etc.),
              so showing an always-disabled "Save Changes" there was misleading —
              render it only where it does something. */}
          {activeTab === 'categorization' && !hasNoAccount && (
            <div className="flex items-center gap-3">
              {saveError && <span role="alert" className="text-sm text-destructive">{saveError}</span>}
              {saved && !hasChanges && (
                <span className="text-sm text-green-600">Settings saved!</span>
              )}
              <button
                onClick={() => void saveSettings()}
                disabled={!hasChanges}
                className={`flex items-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-colors ${
                  hasChanges
                    ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                    : 'bg-muted text-muted-foreground cursor-not-allowed'
                }`}
              >
                <Save className="h-4 w-4" />
                Save Changes
              </button>
            </div>
          )}
        </div>

        {/* Tabs */}
        <div className="shrink-0 px-6 border-b border-border">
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

        {/* Content */}
        <div className="flex-1 min-h-0 min-w-0 overflow-y-auto px-6 py-6">
          {activeTab === 'dashboard' && (hasNoAccount ? <NoAccountEmptyState purpose="This page shows what AI does with your mail. Add a mailbox to use it." /> : (
            <div className="w-full min-w-0 space-y-8">
              <AIBoxDashboard onNavigateToCategory={onNavigateToCategory} />
              <AgentDashboard
                onNavigateToEmail={onNavigateToEmail}
                onNavigateToContacts={onNavigateToContacts}
                onRefresh={() => useEmailStore.setState({ aiCategoryCountsLastUpdate: Date.now() })}
              />
            </div>
          ))}
          <div className="w-full min-w-0">
            {activeTab === 'providers' && (
              <ProvidersTab aiProviders={aiProviders} setAiProviders={setAiProviders} />
            )}
            {activeTab === 'categorization' && (hasNoAccount ? <NoAccountEmptyState purpose="Every account has its own categories. Add a mailbox to see them." /> : (
              <CategorizationTab
                aiProviders={aiProviders}
                settings={settings}
                updateSetting={updateSetting}
                promptDrafts={promptDrafts}
                onPromptDraft={setPromptDraft}
                onSavePrompt={savePrompt}
                storedPromptsVersion={promptsSavedHere}
                onOpenAgentTab={() => setActiveTab('agent')}
              />
            ))}
            {activeTab === 'conversation' && (
              <ConversationTab aiProviders={aiProviders} />
            )}
            {activeTab === 'agent' && (
              <AgentTab aiProviders={aiProviders} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
