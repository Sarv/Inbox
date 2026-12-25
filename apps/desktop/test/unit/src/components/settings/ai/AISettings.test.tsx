// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AISettings } from '../../../../../../src/components/settings/ai/AISettings';
import { cleanup, fire, render, settle } from '../../../../../helpers/render';

const store = vi.hoisted(() => ({ accounts: [{ id: 'acct-a' }], reloadInboxSettings: vi.fn(), setState: vi.fn() }));
vi.mock('../../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((select: (state: typeof store) => unknown) => select(store), { getState: () => store, setState: store.setState }),
}));
const savePrompt = vi.hoisted(() => vi.fn<(slug: string, prompt: string) => Promise<string | undefined>>());
vi.mock('../../../../../../src/components/settings/ai/category-changes', () => ({ saveCategoryPrompt: savePrompt }));
vi.mock('../../../../../../src/services/ai-service', () => ({ loadAISettings: () => ({ providers: [] }) }));
vi.mock('../../../../../../src/components/aibox/AIBoxDashboard', () => ({
  AIBoxDashboard: ({ onNavigateToCategory }: { onNavigateToCategory?: (category: string) => void }) => (
    <section aria-label="AI processing"><button onClick={() => onNavigateToCategory?.('finance')}>Open category mail</button></section>
  ),
}));
vi.mock('../../../../../../src/components/agent/AgentDashboard', () => ({
  AgentDashboard: ({ onNavigateToEmail, onNavigateToContacts, onRefresh }: {
    onNavigateToEmail?: (emailId: string) => void;
    onNavigateToContacts?: () => void;
    onRefresh?: () => void;
  }) => (
    <section aria-label="Agent overview">
      <button onClick={() => onNavigateToEmail?.('proposal-email')}>Open agent email</button>
      <button onClick={onNavigateToContacts}>Browse contacts</button>
      <button onClick={onRefresh}>Refresh agent</button>
    </section>
  ),
}));
vi.mock('../../../../../../src/components/settings/ai/ProvidersTab', () => ({ ProvidersTab: () => <h2>Provider configuration</h2> }));
vi.mock('../../../../../../src/components/settings/ai/ConversationTab', () => ({ ConversationTab: () => <h2>Conversation configuration</h2> }));
vi.mock('../../../../../../src/components/settings/ai/AgentTab', () => ({ AgentTab: () => <h2>Agent configuration</h2> }));
vi.mock('../../../../../../src/components/settings/ai/CategorizationTab', () => ({
  CategorizationTab: ({ onOpenAgentTab, updateSetting, promptDrafts, onPromptDraft, onSavePrompt, storedPromptsVersion }: {
    onOpenAgentTab: () => void;
    updateSetting: (key: 'maxEmailsPerFolder', value: number) => void;
    promptDrafts: Record<string, string>;
    onPromptDraft: (slug: string, prompt: string | undefined) => void;
    onSavePrompt: (slug: string) => Promise<string | undefined>;
    storedPromptsVersion: number;
  }) => (
    <section aria-label="Categorization configuration">
      <h2>Categorization configuration</h2>
      <button onClick={onOpenAgentTab}>Open Email Agent</button>
      <button onClick={() => updateSetting('maxEmailsPerFolder', 250)}>Change categorization setting</button>
      <output data-version={storedPromptsVersion}>{JSON.stringify(promptDrafts)}</output>
      <button onClick={() => onPromptDraft('important', 'mine')}>Type a prompt</button>
      <button onClick={() => onPromptDraft('important', 'mine, longer')}>Type on</button>
      <button onClick={() => onPromptDraft('important', undefined)}>Type it back</button>
      <button onClick={() => void onSavePrompt('important')}>Save prompt</button>
    </section>
  ),
}));

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  savePrompt.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

const button = (view: ReturnType<typeof render>, label: string) =>
  view.all('button').find((element) => element.textContent === label) ?? null;

describe('combined AI page', () => {
  it('keeps AI processing first and the agent overview below it on Dashboard', () => {
    const view = render(<AISettings />);
    expect(view.find('h1')?.textContent).toBe('AI');
    expect(view.all('section').map((section) => section.getAttribute('aria-label')))
      .toEqual(['AI processing', 'Agent overview']);
    expect(view.find('h2')).toBeNull(); // No configuration tab replaces either dashboard.
  });

  it('preserves every configuration tab and returns to the combined Dashboard', () => {
    const view = render(<AISettings />);
    const tabs = [
      ['Providers', 'Provider configuration'],
      ['Categorization', 'Categorization configuration'],
      ['Conversation Mode', 'Conversation configuration'],
      ['Email Agent', 'Agent configuration'],
    ];
    for (const [label, content] of tabs) {
      fire(button(view, label!), 'click');
      expect(view.container.textContent).toContain(content);
      expect(view.byLabel('AI processing')).toBeNull();
      expect(view.byLabel('Agent overview')).toBeNull();
    }
    fire(button(view, 'Dashboard'), 'click');
    expect(view.byLabel('AI processing')).not.toBeNull();
    expect(view.byLabel('Agent overview')).not.toBeNull();
  });

  // Breaks: a tab returns whose "View Cached Selectors" button crashed the
  // whole window, for an AI check the app no longer makes. Hiding signatures is
  // set in Settings, Inbox.
  it('has no Signatures tab', () => {
    expect(button(render(<AISettings />), 'Signatures')).toBeNull();
  });

  it('keeps the standalone Inbox Agent out of the AI configuration tabs', () => {
    const view = render(<AISettings />);
    expect(button(view, 'Assistant')).toBeNull();
    expect(button(view, 'Inbox Agent')).toBeNull();
    expect(button(view, 'Dashboard')).not.toBeNull();
    expect(button(view, 'Email Agent')).not.toBeNull();
  });

  it('keeps the categorization shortcut pointed at agent configuration', () => {
    const view = render(<AISettings initialTab="categorization" />);
    fire(button(view, 'Open Email Agent'), 'click');
    expect(view.find('h2')?.textContent).toBe('Agent configuration');
    expect(view.byLabel('Agent overview')).toBeNull();
  });

  it('keeps provider deep links separate from the default Dashboard', () => {
    const view = render(<AISettings initialTab="providers" />);
    expect(view.find('h2')?.textContent).toBe('Provider configuration');
    expect(view.byLabel('Agent overview')).toBeNull();
  });

  it('follows provider deep links and returns to Dashboard without remounting the page', () => {
    const view = render(<AISettings />);
    view.rerender(<AISettings initialTab="providers" />);
    expect(view.find('h2')?.textContent).toBe('Provider configuration');
    expect(view.byLabel('Agent overview')).toBeNull();
    view.rerender(<AISettings />);
    expect(view.byLabel('AI processing')).not.toBeNull();
    expect(view.byLabel('Agent overview')).not.toBeNull();
  });

  it('honors repeated provider shortcuts and sidebar Dashboard requests after changing tabs', () => {
    const view = render(<AISettings initialTab="providers" tabRequestId={1} />);
    fire(button(view, 'Dashboard'), 'click');
    view.rerender(<AISettings initialTab="providers" tabRequestId={2} />);
    expect(view.find('h2')?.textContent).toBe('Provider configuration');
    view.rerender(<AISettings tabRequestId={3} />);
    fire(button(view, 'Providers'), 'click');
    view.rerender(<AISettings tabRequestId={4} />);
    expect(view.byLabel('Agent overview')).not.toBeNull();
  });

  it('connects category, agent email and contact actions and refreshes processing counts', () => {
    const onNavigateToCategory = vi.fn();
    const onNavigateToEmail = vi.fn();
    const onNavigateToContacts = vi.fn();
    const view = render(<AISettings {...{ onNavigateToCategory, onNavigateToEmail, onNavigateToContacts }} />);
    fire(button(view, 'Open category mail'), 'click');
    fire(button(view, 'Open agent email'), 'click');
    fire(button(view, 'Browse contacts'), 'click');
    fire(button(view, 'Refresh agent'), 'click');
    expect(onNavigateToCategory).toHaveBeenCalledWith('finance');
    expect(onNavigateToEmail).toHaveBeenCalledWith('proposal-email');
    expect(onNavigateToContacts).toHaveBeenCalledOnce();
    expect(store.setState).toHaveBeenCalledWith({ aiCategoryCountsLastUpdate: expect.any(Number) });
  });

  it('preserves categorization Save and the unsaved-changes guard', () => {
    const onDirtyChange = vi.fn();
    const view = render(<AISettings initialTab="categorization" onDirtyChange={onDirtyChange} />);
    fire(button(view, 'Change categorization setting'), 'click');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    fire(button(view, 'Save Changes'), 'click');
    expect(JSON.parse(localStorage.getItem('sarvinbox-settings')!)).toMatchObject({ maxEmailsPerFolder: 250 });
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(store.reloadInboxSettings).toHaveBeenCalledOnce();
  });
});

describe('a changed category prompt', () => {
  const drafts = (view: ReturnType<typeof render>) => JSON.parse(view.find('output')!.textContent!) as unknown;
  const open = () => {
    const onDirtyChange = vi.fn();
    const view = render(<AISettings initialTab="categorization" onDirtyChange={onDirtyChange} />);
    return { view, dirty: () => onDirtyChange.mock.lastCall![0] as boolean };
  };

  // Breaks: a prompt the user worked on is gone, without a question, when they look at
  // another tab or leave the page.
  it('is kept across the tabs, and counts as unsaved', () => {
    const { view, dirty } = open();
    fire(button(view, 'Type a prompt'), 'click');
    expect(dirty()).toBe(true);
    fire(button(view, 'Providers'), 'click');
    expect(dirty()).toBe(true);
    fire(button(view, 'Categorization'), 'click');
    expect(drafts(view)).toEqual({ important: 'mine' });
    fire(button(view, 'Type it back'), 'click');
    expect(dirty()).toBe(false);
  });

  // Breaks: "Save Changes" says "Settings saved!" while the prompt was not stored.
  it('is stored by "Save Changes", and stays unsaved with the reason when that fails', async () => {
    const { view, dirty } = open();
    fire(button(view, 'Type a prompt'), 'click');
    savePrompt.mockResolvedValueOnce('Could not save the category.');
    fire(button(view, 'Save Changes'), 'click');
    await settle();
    expect(view.find('[role="alert"]')!.textContent).toBe('Could not save the category.');
    expect(view.container.textContent).not.toContain('Settings saved!');
    expect(dirty()).toBe(true);
    fire(button(view, 'Save Changes'), 'click');
    await settle();
    expect(savePrompt).toHaveBeenLastCalledWith('important', 'mine');
    expect(view.container.textContent).toContain('Settings saved!');
    expect(dirty()).toBe(false);
    expect(view.find('output')!.dataset.version).toBe('2'); // the tab reads the stored prompts again
  });

  // Breaks: words typed while the save was under way are lost.
  it('keeps what was typed while it was being stored', async () => {
    const { view, dirty } = open();
    fire(button(view, 'Type a prompt'), 'click');
    let done!: (failed: undefined) => void;
    savePrompt.mockReturnValueOnce(new Promise((resolve) => { done = resolve; }));
    fire(button(view, 'Save prompt'), 'click');
    fire(button(view, 'Type on'), 'click');
    done(undefined);
    await settle();
    expect(drafts(view)).toEqual({ important: 'mine, longer' });
    expect(dirty()).toBe(true);
  });
});
