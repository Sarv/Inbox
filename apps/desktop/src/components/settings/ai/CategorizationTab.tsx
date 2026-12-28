import { failureCause } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { Save, Loader2, Trash2, Plus, Pencil, RotateCcw, Sparkles, AlertCircle, Lock } from 'lucide-react';
import { useState, useEffect, useCallback } from 'react';

import { isAIAssistEnabled } from '../../../services/agent-settings';
import { AIProvider } from '../../../services/ai-service';
import { requestConfirm } from '../../../store/confirm-service';
import { ICON_MAP, COLOR_MAP, type CategoryDefinition } from '../../aibox/types';
import { IconButton, Tooltip } from '../../Tooltip';
import type { AppSettings } from '../types';

import { AddCategoryDialog } from './AddCategoryDialog';
import { ipcRefusal } from './category-changes';

const log = createLogger('CategorizationTab');

/** Instructions the user changed and has not saved, by category. */
export type PromptDrafts = Record<string, string>;

interface CategorizationTabProps {
  aiProviders: AIProvider[];
  settings: AppSettings;
  updateSetting: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
  /** Kept by the page, so they survive a look at another tab and leaving asks about them. */
  promptDrafts: PromptDrafts;
  /** Undefined: there is nothing unsaved for this category any more. */
  onPromptDraft: (slug: string, prompt: string | undefined) => void;
  /** Store that category's draft; the sentence to show when it failed. */
  onSavePrompt: (slug: string) => Promise<string | undefined>;
  /** Changes when the page stored prompts itself. */
  storedPromptsVersion?: number;
  /** Switch AI Settings to the Email Agent tab, where the AI Assist switch lives. */
  onOpenAgentTab?: () => void;
}

export function CategorizationTab({ aiProviders, settings, updateSetting, promptDrafts, onPromptDraft, onSavePrompt, storedPromptsVersion, onOpenAgentTab }: CategorizationTabProps) {
  // There is deliberately NO on/off switch here. Automatic sorting is one LLM
  // call per new email in the main-process pipeline, and AI Assist (Email Agent
  // tab) is the only thing that gates it. This tab used to carry its own "Smart
  // Email Categorization" switch that the pipeline never read, so switching it
  // off stopped nothing while mail kept going to the AI provider. Show the real
  // state instead, and send the user to the real switch.
  const [aiAssistOn] = useState(isAIAssistEnabled);
  const hasProvider = aiProviders.length > 0;
  const sortingOn = hasProvider && aiAssistOn;
  // Dynamic category definitions state
  const [categoryDefs, setCategoryDefs] = useState<CategoryDefinition[]>([]);
  const [loadingCategoryDefs, setLoadingCategoryDefs] = useState(false);
  const [expandedCategorySlug, setExpandedCategorySlug] = useState<string | null>(null);
  const [showAddCategory, setShowAddCategory] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Load category definitions on mount
  const loadCategoryDefs = useCallback(async () => {
    setLoadingCategoryDefs(true);
    try {
      const result = await window.electronAPI?.ai?.getCategoryDefinitions();
      if (result?.success && result.data) {
        setCategoryDefs(result.data);
      } else {
        setError(result?.error || 'Could not load your categories.');
      }
    } catch (e) {
      log.warn('could not load the categories:', failureCause(e));
      setError('Could not load your categories.');
    } finally {
      setLoadingCategoryDefs(false);
    }
  }, []);

  useEffect(() => {
    void loadCategoryDefs();
  }, [loadCategoryDefs, storedPromptsVersion]);

  /** Make one change in main, and show it only once it was stored. */
  const change = async (request: Parameters<typeof ipcRefusal>[0], failed: string, apply: (data: unknown) => void) => {
    setError(null);
    const answer = await ipcRefusal(request, failed);
    if (answer.error !== undefined) setError(answer.error);
    else apply(answer.data);
  };
  const replaceDef = (slug: string, patch: Partial<CategoryDefinition>) =>
    setCategoryDefs((prev) => prev.map((def) => (def.slug === slug ? { ...def, ...patch } : def)));

  const handleToggleCategory = (slug: string, isEnabled: boolean) => change(
    () => window.electronAPI.ai.toggleCategoryDefinition(slug, isEnabled), 'Could not save the category.',
    () => replaceDef(slug, { isEnabled }),
  );

  const handleDeleteCategory = async (cat: CategoryDefinition) => {
    if (!(await requestConfirm({
      title: `Delete "${cat.name}"?`,
      message: 'It is taken off every email of this account that has it. The emails stay.',
      confirmLabel: 'Delete',
    }))) return;
    await change(() => window.electronAPI.ai.deleteCategoryDefinition(cat.slug), 'Could not delete the category.', () => {
      setCategoryDefs((prev) => prev.filter((def) => def.slug !== cat.slug));
      onPromptDraft(cat.slug, undefined);
      setExpandedCategorySlug((open) => (open === cat.slug ? null : open));
    });
  };

  const handleSaveCategoryPrompt = async (slug: string, prompt: string) => {
    const failed = await onSavePrompt(slug);
    setError(failed ?? null);
    if (failed === undefined) replaceDef(slug, { prompt });
  };

  const handleRestoreCategory = async (cat: CategoryDefinition) => {
    if (!(await requestConfirm({
      title: `Restore the original "${cat.name}"?`,
      message: 'Its name, description, prompt, icon and color become what they were when the app was installed. Your own prompt for it is replaced.',
      confirmLabel: 'Restore',
      destructive: false,
    }))) return;
    await change(() => window.electronAPI.ai.restoreCategoryDefinition(cat.slug), 'Could not restore the category.', (restored) => {
      replaceDef(cat.slug, restored as CategoryDefinition);
      onPromptDraft(cat.slug, undefined);
    });
  };

  return (
    <div className="w-full min-w-0 space-y-6">
      {/* Automatic sorting status — read-only; AI Assist is the switch */}
      <div
        data-testid="auto-sorting-status"
        className={`rounded-lg border p-4 ${sortingOn ? 'border-primary/50 bg-primary/5' : 'border-border bg-muted/30'}`}
      >
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 flex-1 min-w-0">
            <Sparkles className={`h-5 w-5 flex-shrink-0 ${sortingOn ? 'text-primary' : 'text-muted-foreground'}`} />
            <div className="min-w-0">
              <div className="font-medium flex items-center gap-2">
                Automatic sorting
                {sortingOn ? (
                  <span className="text-xs px-2 py-0.5 bg-green-500/20 text-green-600 dark:text-green-400 rounded-full">On</span>
                ) : (
                  <span className="text-xs px-2 py-0.5 bg-muted text-muted-foreground rounded-full">Off</span>
                )}
              </div>
              <div className="text-sm text-muted-foreground">
                {!hasProvider
                  ? 'No AI provider is connected, so new mail is not sent anywhere for sorting.'
                  : aiAssistOn
                    ? 'New mail is sent to your AI provider and sorted into the categories below as it arrives. AI Assist controls this: turn it off in Email Agent to stop.'
                    : 'AI Assist is off, so new mail is not sent to your AI provider for sorting. Turn it on in Email Agent.'}
              </div>
            </div>
          </div>
          {hasProvider && onOpenAgentTab && (
            <button
              type="button"
              onClick={onOpenAgentTab}
              className="flex-shrink-0 text-sm px-3 py-1.5 border border-border rounded-md hover:bg-accent transition-colors"
            >
              Open Email Agent
            </button>
          )}
        </div>
      </div>

      <div className="p-3 bg-blue-500/10 border border-blue-500/20 rounded-lg">
        <div className="flex items-start gap-2">
          <AlertCircle className="h-4 w-4 text-blue-500 mt-0.5 flex-shrink-0" />
          <div className="text-sm">
            <p className="font-medium text-blue-600 dark:text-blue-400">How categorization works</p>
            <p className="text-muted-foreground mt-1">
              Each category below has its own prompt sent to the AI. Emails can match multiple categories or none.
              Disable categories to exclude them from processing. Add custom categories for your specific needs.
            </p>
          </div>
        </div>
      </div>

      {/* Category List */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <label className="text-sm font-medium">Categories</label>
          <button
            onClick={() => setShowAddCategory(true)}
            className="flex items-center gap-1 text-xs px-2 py-1 bg-primary text-primary-foreground hover:bg-primary/90 rounded transition-colors"
          >
            <Plus className="h-3 w-3" />
            Add Category
          </button>
        </div>

        {error && <p role="alert" className="mb-3 text-sm text-destructive">{error}</p>}
        {loadingCategoryDefs && categoryDefs.length === 0 ? (
          <div className="flex items-center justify-center py-4">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <div className="space-y-2">
            {categoryDefs.map((cat) => {
              const isCatExpanded = expandedCategorySlug === cat.slug;
              const draft = promptDrafts[cat.slug];
              return (
                <div key={cat.slug} className={`rounded-lg border ${cat.isEnabled ? 'border-border' : 'border-border/50 opacity-60'}`}>
                  {/* Category header */}
                  <div className="flex items-center gap-3 p-3">
                    {(() => {
                      const CatIcon = ICON_MAP[cat.icon] || ICON_MAP.Tag;
                      const catColor = COLOR_MAP[cat.color] || COLOR_MAP.blue;
                      return (
                        <div className={`p-1.5 rounded-md flex-shrink-0 ${catColor.bg}`}>
                          <CatIcon className={`h-3.5 w-3.5 ${catColor.text}`} />
                        </div>
                      );
                    })()}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium">{cat.name}</span>
                        {cat.isSystem && (
                          <Tooltip content="Built-in category" delayMs={40}>
                            <span aria-label="Built-in category" role="img"><Lock className="h-3 w-3 text-muted-foreground" /></span>
                          </Tooltip>
                        )}
                        {draft !== undefined && <span className="text-xs text-amber-600 dark:text-amber-400">Prompt not saved</span>}
                      </div>
                      {cat.description && (
                        <div className="text-xs text-muted-foreground mt-0.5">{cat.description}</div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      <IconButton
                        icon={<Pencil className="h-3.5 w-3.5" />} tooltip={`Edit the prompt of ${cat.name}`} size="sm"
                        onClick={() => setExpandedCategorySlug(isCatExpanded ? null : cat.slug)} aria-expanded={isCatExpanded}
                      />
                      {!cat.isSystem && (
                        <IconButton
                          icon={<Trash2 className="h-3.5 w-3.5" />} tooltip={`Delete ${cat.name}`} size="sm"
                          className="text-destructive hover:bg-destructive/10" onClick={() => void handleDeleteCategory(cat)}
                        />
                      )}
                      <label className="relative inline-flex items-center cursor-pointer ml-1">
                        <input
                          type="checkbox"
                          aria-label={`Use ${cat.name}`}
                          checked={cat.isEnabled}
                          onChange={() => void handleToggleCategory(cat.slug, !cat.isEnabled)}
                          className="sr-only peer"
                        />
                        <div className="w-9 h-5 bg-muted peer-focus:outline-none peer-focus:ring-2 peer-focus:ring-ring rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-primary"></div>
                      </label>
                    </div>
                  </div>

                  {/* Expanded prompt editor */}
                  {isCatExpanded && (
                    <div className="border-t border-border p-3 space-y-2">
                      <textarea
                        aria-label={`Prompt for ${cat.name}`}
                        value={draft ?? cat.prompt}
                        onChange={(e) => onPromptDraft(cat.slug, e.target.value === cat.prompt ? undefined : e.target.value)}
                        className="w-full px-3 py-2 bg-background border border-input rounded-md text-xs font-mono min-h-[120px] focus:outline-none focus:ring-2 focus:ring-ring resize-y"
                        placeholder="Enter the AI prompt for this category..."
                      />
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => { if (draft !== undefined) void handleSaveCategoryPrompt(cat.slug, draft); }}
                          disabled={draft === undefined}
                          className="flex items-center gap-1 text-xs px-2 py-1 bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 rounded transition-colors"
                        >
                          <Save className="h-3 w-3" />
                          Save Prompt
                        </button>
                        <button
                          onClick={() => setExpandedCategorySlug(null)}
                          className="text-xs px-2 py-1 text-muted-foreground hover:text-foreground hover:bg-accent rounded transition-colors"
                        >
                          Close
                        </button>
                        {cat.isSystem && (
                          <button
                            onClick={() => void handleRestoreCategory(cat)}
                            className="ml-auto flex items-center gap-1 text-xs px-2 py-1 text-muted-foreground hover:text-foreground hover:bg-accent rounded transition-colors"
                          >
                            <RotateCcw className="h-3 w-3" />
                            Restore original
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {showAddCategory && (
        <AddCategoryDialog
          onClose={() => setShowAddCategory(false)}
          onAdded={(added) => { setCategoryDefs((prev) => [...prev, added]); setShowAddCategory(false); }}
        />
      )}

      {/* AI Processing Limit */}
      <div className="flex items-center justify-between p-3 bg-muted/50 rounded-lg">
        <div>
          <div className="font-medium">AI Processing Limit</div>
          <div className="text-sm text-muted-foreground">
            Maximum latest unread emails to process per run
          </div>
        </div>
        <select
          value={settings.maxAIProcessingEmails}
          onChange={(e) => updateSetting('maxAIProcessingEmails', Number(e.target.value))}
          className="px-3 py-1.5 bg-background border border-border rounded text-sm"
        >
          <option value={100}>100</option>
          <option value={250}>250</option>
          <option value={500}>500</option>
          <option value={1000}>1,000</option>
          <option value={2500}>2,500</option>
          <option value={5000}>5,000</option>
          <option value={10000}>All (10,000+)</option>
        </select>
      </div>

      {aiProviders.length === 0 && (
        <div className="p-4 bg-yellow-500/10 border border-yellow-500/20 rounded-lg text-sm">
          <div className="font-medium text-yellow-600 dark:text-yellow-400">No AI Provider Configured</div>
          <div className="text-muted-foreground mt-1">
            Add an AI provider in the Providers tab to enable categorization.
          </div>
        </div>
      )}
    </div>
  );
}
