import { Loader2, Pencil, Plus, Star, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { useAIAssistEnabled } from '../../../hooks/useAIAssistEnabled';
import { setAIAssistEnabled } from '../../../services/agent-settings';
import {
  endUncheckedSarvSignIn, loadAISettings, PROVIDER_CONFIGS, removeProviderAndEndSignIn, setDefaultProvider, syncAIProviderToMain,
  testProvider, type AIProvider,
} from '../../../services/ai-service';
import { requestConfirm } from '../../../store/confirm-service';
import { AISetupStep, type AISetupStage } from '../../onboarding/AISetupStep';
import { ProviderIcon } from '../../onboarding/ProviderIcon';
import { SavedAIKeyStorageNotice } from '../../SavedAIKeyStorageNotice';
import { SetupDialog } from '../../SetupDialog';
import { IconButton } from '../../Tooltip';
import { useSignInEndingNotices } from '../useSignInEndingNotices';

interface ProvidersTabProps {
  aiProviders: AIProvider[];
  setAiProviders: React.Dispatch<React.SetStateAction<AIProvider[]>>;
}

/** How long a test may wait for an answer: as long as the test in the setup form. */
const TEST_LIMIT_MS = 60_000;

/** What removing this provider costs: its saved key (or its sign-in), and all AI when it is the only one. */
function removalMessage(provider: AIProvider, last: boolean): string {
  const secret = provider.authMethod === 'oauth' ? 'Its sign-in is no longer used for AI.' : 'Its settings and saved key are deleted.';
  if (last) return `${secret} AI stops: new mail is not sorted, and no replies are drafted, until you add a provider again.`;
  return provider.isDefault ? `${secret} AI goes on with your other provider.` : secret;
}

export function ProvidersTab({ aiProviders, setAiProviders }: ProvidersTabProps) {
  const [flow, setFlow] = useState<{ editing?: AIProvider } | null>(null);
  const [stage, setStage] = useState<AISetupStage>('provider');
  const [testingProviderId, setTestingProviderId] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ id: string; success: boolean; message: string } | null>(null);
  const [keyStorageWarning, setKeyStorageWarning] = useState(false);
  const [saving, setSaving] = useState(false);
  // The last AI provider on a Sarv sign-in was removed, but Sarv did not
  // confirm the sign-in ended, or main could not read the account list, so it
  // ended nothing and the sign-in is still active.
  const signInNotices = useSignInEndingNotices((signIn) => endUncheckedSarvSignIn(signIn.email));
  /** The test that is running; none once it was cancelled, replaced or this page was left. */
  const testing = useRef<AbortController | null>(null);
  const aiAssistOn = useAIAssistEnabled();
  const stopTest = () => {
    const running = testing.current;
    testing.current = null;
    running?.abort();
  };
  useEffect(() => stopTest, []);

  const refresh = (): Promise<void> => {
    setTestResult(null);
    setAiProviders(loadAISettings().providers);
    return syncAIProviderToMain();
  };

  // Removing the last provider on a Sarv sign-in also ends that sign-in (CASA
  // 2.2.1). The provider leaves the list at once; the user hears back only if
  // Sarv could not confirm, as when a Sarv mailbox is removed.
  const handleRemove = async (provider: AIProvider) => {
    if (!(await requestConfirm({
      title: `Remove ${provider.name}?`,
      message: removalMessage(provider, aiProviders.length === 1),
      confirmLabel: 'Remove',
    }))) return;
    const ending = removeProviderAndEndSignIn(provider.id);
    void refresh();
    const ended = await ending;
    if (ended) signInNotices.report({ email: ended.email, provider: 'sarv', removed: `${provider.name} for ${ended.email}` }, ended.revocation);
  };

  const openFlow = (editing?: AIProvider) => {
    setTestResult(null);
    setStage(editing ? 'connection' : 'provider');
    setFlow(editing ? { editing } : {});
  };

  const handleTestProvider = async (provider: AIProvider) => {
    stopTest();
    const controller = new AbortController();
    testing.current = controller;
    setTestingProviderId(provider.id);
    setTestResult(null);
    let late = false;
    const limit = setTimeout(() => { late = true; controller.abort(); }, TEST_LIMIT_MS);
    const result = await testProvider(provider, { signal: controller.signal });
    clearTimeout(limit);
    if (testing.current !== controller) return;
    testing.current = null;
    setTestingProviderId(null);
    // Stays until the next action: a sentence that goes away by itself is missed.
    setTestResult({ id: provider.id, ...result, ...(late && !result.success ? { message: 'The AI provider did not answer in time. Try again.' } : {}) });
  };

  const cancelTest = () => {
    stopTest();
    setTestingProviderId(null);
  };

  return (<>
    <div className="w-full min-w-0 space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div><h3 className="text-lg font-semibold">AI providers</h3><p className="mt-1 text-sm text-muted-foreground">Connect a provider and choose the model Inbox uses.</p></div>
        <button type="button" onClick={() => openFlow()} className="flex shrink-0 items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"><Plus className="h-4 w-4" />Add provider</button>
      </div>
      {keyStorageWarning && <SavedAIKeyStorageNotice className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm" />}
      {signInNotices.notices}
      {aiProviders.length > 0 && !aiAssistOn && (
        <div data-testid="ai-assist-off" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm">
          <span>AI Assist is off: new mail is not sorted, and no replies are drafted.</span>
          <button type="button" onClick={() => setAIAssistEnabled(true)} className="shrink-0 rounded-lg border border-border bg-background px-3 py-1.5 text-sm hover:bg-accent">Turn on AI Assist</button>
        </div>
      )}
      {aiProviders.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border p-8 text-center"><p className="font-medium">No AI providers connected</p><p className="mt-2 text-sm text-muted-foreground">Add Sarv AI, OpenAI, Google Gemini or your own AI server.</p></div>
      ) : (
        <div className="space-y-3">
          {aiProviders.map((provider) => (
            <div key={provider.id} className={`flex flex-wrap items-center justify-between gap-4 rounded-2xl border p-4 ${provider.isDefault ? 'border-primary bg-primary/5' : 'border-border bg-muted/30'}`}>
              <div className="flex min-w-0 items-center gap-3">
                <ProviderIcon id={provider.type === 'sarv' ? 'sarv-ai' : provider.type} className="h-9 w-9 shrink-0" />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 font-medium">{provider.name}{provider.isDefault && <span className="flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary"><Star className="h-3 w-3 fill-primary" />Default</span>}</div>
                  <div className="text-sm text-muted-foreground">Model: {PROVIDER_CONFIGS[provider.type].models.find((model) => model.id === provider.model)?.name || provider.model}</div>
                  {provider.authMethod === 'oauth' && <div className="text-xs text-muted-foreground">Connected as {provider.oauthEmail}</div>}
                  {provider.baseUrl && <div className="mt-0.5 break-all text-xs text-muted-foreground">{provider.baseUrl}</div>}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {testResult?.id === provider.id && <span role="status" className={`rounded-lg px-2 py-1 text-xs ${testResult.success ? 'bg-green-500/10 text-green-600' : 'bg-destructive/10 text-destructive'}`}>{testResult.message}</span>}
                <button type="button" aria-label={`Test ${provider.name}`} onClick={() => { void handleTestProvider(provider); }} disabled={testingProviderId === provider.id} className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50">{testingProviderId === provider.id && <Loader2 className="h-4 w-4 animate-spin" />}{testingProviderId === provider.id ? 'Testing…' : 'Test'}</button>
                {testingProviderId === provider.id && <button type="button" aria-label={`Cancel the test of ${provider.name}`} onClick={cancelTest} className="rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-accent">Cancel</button>}
                <IconButton onClick={() => openFlow(provider)} icon={<Pencil className="h-4 w-4" />} tooltip={`Edit ${provider.name}`} size="sm" />
                {!provider.isDefault && <button type="button" onClick={() => { setDefaultProvider(provider.id); void refresh(); }} className="rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-accent">Make default</button>}
                <IconButton onClick={() => { void handleRemove(provider); }} icon={<Trash2 className="h-4 w-4" />} tooltip={`Remove ${provider.name}`} className="text-destructive hover:bg-destructive/10" size="sm" />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
      {/* Outside the box above: its spacing gave the overlay a top margin, and a strip of
          the page stayed uncovered. */}
      {flow && (
        <SetupDialog title={flow.editing ? `Edit ${flow.editing.name}` : 'Add AI provider'} steps={['Provider', 'Connection', 'Model']} activeStep={(['provider', 'connection', 'model'] as const).indexOf(stage)} closeDisabled={saving} onClose={() => setFlow(null)}>
          <AISetupStep
            context="settings" editingProvider={flow.editing} stage={stage} active preferSarv={false}
            onStageChange={setStage} onBackToEmail={() => setFlow(null)} onSavingChange={setSaving}
            onComplete={(result) => {
              if (result.enabled) {
                const known = refresh();
                // The ticked box says that new mail is sorted as it arrives, and AI
                // Assist is the switch for that. Main has the provider first: mail
                // looked at without one counts as failed. A provider that is only
                // edited leaves the switch as it is; the line above says when it is off.
                if (!flow.editing && !aiAssistOn) void known.then(() => { setAIAssistEnabled(true); });
                setKeyStorageWarning(result.keyStorageEncrypted === false);
              }
              setFlow(null);
            }}
          />
        </SetupDialog>
      )}
  </>);
}
