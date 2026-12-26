// @vitest-environment happy-dom
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CategorizationTab, type PromptDrafts } from '../../../../../src/components/settings/ai/CategorizationTab';
import { saveCategoryPrompt } from '../../../../../src/components/settings/ai/category-changes';
import { defaultSettings } from '../../../../../src/components/settings/types';
import type { AIProvider } from '../../../../../src/services/ai-service';
import { cleanup, fire, render, settle, toggle, typeInto, type Mounted } from '../../../../helpers/render';

const { requestConfirm } = vi.hoisted(() => ({ requestConfirm: vi.fn() }));
vi.mock('../../../../../src/store/confirm-service', () => ({ requestConfirm }));

// What breaks if this suite goes red: the Categorization tab tells the user
// something about automatic sorting that is not true. It used to carry its own
// "Smart Email Categorization" switch that the pipeline never read, so turning
// it off stopped nothing while new mail kept going to the AI provider. The tab
// now shows the real state, which AI Assist (Email Agent tab) controls.

const PROVIDER = { id: 'p1', name: 'Test', type: 'openai', apiKey: 'k', model: 'm', isDefault: true } as unknown as AIProvider;
const AGENT_CONFIG_KEY = 'sarvinbox-agent-config';

const api = {
  ai: {
    getCategoryDefinitions: vi.fn(async (): Promise<{ success: boolean; data?: unknown[]; error?: string }> => ({ success: true, data: [] })),
    createCategoryDefinition: vi.fn(), restoreCategoryDefinition: vi.fn(), upsertCategoryDefinition: vi.fn(),
    deleteCategoryDefinition: vi.fn(), toggleCategoryDefinition: vi.fn(),
  },
};

/** The page's side: it keeps the drafts and stores them (AISettings.tsx). */
function Page({ providers, onOpenAgentTab }: { providers: AIProvider[]; onOpenAgentTab: () => void }) {
  const [drafts, setDrafts] = useState<PromptDrafts>({});
  const change = (slug: string, prompt: string | undefined) =>
    setDrafts(({ [slug]: _old, ...rest }) => (prompt === undefined ? rest : { ...rest, [slug]: prompt }));
  return (
    <CategorizationTab
      aiProviders={providers} settings={defaultSettings} updateSetting={() => {}} onOpenAgentTab={onOpenAgentTab}
      promptDrafts={drafts} onPromptDraft={change}
      onSavePrompt={async (slug) => { const failed = await saveCategoryPrompt(slug, drafts[slug]!); if (failed === undefined) change(slug, undefined); return failed; }}
    />
  );
}

const mount = async (providers: AIProvider[], onOpenAgentTab = vi.fn()) => {
  const view = render(<Page providers={providers} onOpenAgentTab={onOpenAgentTab} />);
  await settle();
  const status = view.find('[data-testid="auto-sorting-status"]');
  const openButton = view.all('button').find((b) => b.textContent === 'Open Email Agent') ?? null;
  return { view, status, openButton, onOpenAgentTab };
};

beforeEach(() => {
  localStorage.clear();
  for (const call of Object.values(api.ai)) call.mockReset().mockResolvedValue({ success: true, data: [] });
  requestConfirm.mockReset().mockResolvedValue(true);
  vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: api }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('CategorizationTab automatic-sorting status', () => {
  // Breaks: a user who connected a provider is told sorting is off (or not
  // told it is on), and is not shown where to turn it off.
  it('says sorting is ON with a provider and AI Assist on, and names AI Assist as the control', async () => {
    const { status, openButton } = await mount([PROVIDER]);
    expect(status?.textContent).toContain('On');
    expect(status?.textContent).toContain('New mail is sent to your AI provider');
    expect(status?.textContent).toContain('AI Assist');
    expect(openButton).not.toBeNull();
  });

  // Breaks: the tab claims sorting is on (or hides that it is off) when the
  // one real switch is off.
  it('says sorting is OFF when AI Assist is off', async () => {
    localStorage.setItem(AGENT_CONFIG_KEY, JSON.stringify({ enabled: false }));
    localStorage.setItem('sarvinbox-agent-config-version', '2');
    const { status } = await mount([PROVIDER]);
    expect(status?.textContent).toContain('Off');
    expect(status?.textContent).toContain('AI Assist is off, so new mail is not sent');
  });

  // Breaks: an unreadable AI Assist setting is shown as "on" while the app
  // treats it as off (the status must read through the same fail-closed load).
  it('says sorting is OFF when the stored AI Assist setting is unreadable', async () => {
    localStorage.setItem(AGENT_CONFIG_KEY, '{"enabled":tr');
    const { status } = await mount([PROVIDER]);
    expect(status?.textContent).toContain('Off');
  });

  // Breaks: with no provider connected the tab implies mail is being sent.
  it('says sorting is OFF with no provider, and offers no Email Agent link', async () => {
    const { status, openButton } = await mount([]);
    expect(status?.textContent).toContain('Off');
    expect(status?.textContent).toContain('No AI provider is connected');
    expect(openButton).toBeNull();
  });

  // Breaks: the link to the real switch goes nowhere.
  it('opens the Email Agent tab from the status row', async () => {
    const { openButton, onOpenAgentTab } = await mount([PROVIDER]);
    fire(openButton, 'click');
    expect(onOpenAgentTab).toHaveBeenCalledTimes(1);
  });

  // Breaks: THE bug. A second on/off control for sorting comes back that the
  // pipeline does not read. With no categories loaded, the tab has no toggle at
  // all, and a leftover "off" from the old switch changes nothing on screen.
  it('has no sorting switch of its own, and ignores the old switch’s stored value', async () => {
    localStorage.setItem('sarvinbox-ai-features', JSON.stringify([{ id: 'email-categorization', enabled: false }]));
    const { view, status } = await mount([PROVIDER]);
    expect(view.all('input[type="checkbox"]')).toHaveLength(0);
    expect(document.body.textContent).not.toContain('Smart Email Categorization');
    expect(status?.textContent).toContain('On');
  });
});

describe('changing the categories', () => {
  const IMPORTANT = { slug: 'important', name: 'Important', description: 'Urgent', prompt: 'the original', icon: 'Star', color: 'yellow', sortOrder: 1, isSystem: true, isEnabled: true };
  const TRAVEL = { slug: 'travel_plans', name: 'Travel plans', description: null, prompt: 'trips', icon: 'Plane', color: 'blue', sortOrder: 9, isSystem: false, isEnabled: true };
  const button = (view: Mounted, text: string) => view.all('button').find((b) => b.textContent!.trim() === text) as HTMLButtonElement;
  const alert = (view: Mounted) => view.find('[role="alert"]')?.textContent ?? null;
  const open = async () => {
    api.ai.getCategoryDefinitions.mockResolvedValue({ success: true, data: [IMPORTANT, TRAVEL] });
    return (await mount([PROVIDER])).view;
  };
  const openDialog = async () => {
    const view = await open();
    fire(button(view, 'Add Category'), 'click');
    return { view, dialog: () => view.find('[role="dialog"]') };
  };
  const field = (view: Mounted, label: string) => {
    const found = view.all('[role="dialog"] label').find((l) => l.textContent === label) as HTMLLabelElement;
    return document.getElementById(found.htmlFor);
  };
  const add = (view: Mounted) => fire(view.all('[role="dialog"] button').find((b) => b.textContent!.trim() === 'Add Category')!, 'click');

  // Breaks: a name that is taken replaces the other category, or a name in Hindi does
  // nothing at all: either way without a word.
  it('adds what main accepted, and shows why it did not', async () => {
    const { view, dialog } = await openDialog();
    expect(document.activeElement).toBe(field(view, 'Name'));
    typeInto(field(view, 'Name'), 'Important');
    typeInto(field(view, 'AI Prompt'), 'mine');
    api.ai.createCategoryDefinition.mockResolvedValueOnce({ success: false, error: 'This name is already used.' });
    add(view);
    await settle();
    expect(alert(view)).toBe('This name is already used.');
    expect(view.container.textContent).toContain('Urgent'); // the built-in one, untouched

    typeInto(field(view, 'Name'), 'यात्रा');
    expect(alert(view)).toBeNull();
    typeInto(field(view, 'Description'), 'Trips');
    fire(view.byLabel('Plane'), 'click');
    fire(view.byLabel('green'), 'click');
    api.ai.createCategoryDefinition.mockResolvedValueOnce({ success: true, data: { ...TRAVEL, slug: 'category_1a2b3c4d', name: 'यात्रा' } });
    add(view);
    await settle();
    expect(api.ai.createCategoryDefinition).toHaveBeenLastCalledWith({ name: 'यात्रा', description: 'Trips', prompt: 'mine', icon: 'Plane', color: 'green' });
    expect(dialog()).toBeNull();
    expect(view.container.textContent).toContain('यात्रा');
    expect(view.container.textContent).not.toMatch(/category_1a2b3c4d|travel_plans/); // never the internal name
  });

  // Breaks: Escape does nothing, or throws away what was typed; a strip of the page stays
  // uncovered at the top; the icons are named only by a slow native tooltip.
  it('covers the whole window, and closes on Escape after asking about typed text', async () => {
    const { view, dialog } = await openDialog();
    expect(dialog()!.parentElement).toBe(document.body);
    expect(view.all('[role="dialog"] [title]')).toEqual([]);
    typeInto(field(view, 'Name'), 'Trips');
    requestConfirm.mockResolvedValueOnce(false);
    fire(dialog(), 'keydown', { key: 'Escape' });
    await settle();
    expect(dialog()).not.toBeNull();
    fire(dialog(), 'keydown', { key: 'Escape' });
    await settle();
    expect(dialog()).toBeNull();

    // Nothing typed: closed at once, and the same for a click beside it.
    requestConfirm.mockClear();
    fire(button(view, 'Add Category'), 'click');
    fire(dialog(), 'keydown', { key: 'Escape' });
    await settle();
    expect(dialog()).toBeNull();
    fire(button(view, 'Add Category'), 'click');
    fire(dialog(), 'mousedown');
    fire(dialog(), 'click');
    await settle();
    expect(dialog()).toBeNull();
    expect(requestConfirm).not.toHaveBeenCalled();
  });

  // Breaks: a prompt change that main refused looks saved.
  it('stores a changed prompt on top of what is stored now, or keeps it with the reason', async () => {
    const view = await open();
    fire(view.byLabel('Edit the prompt of Important'), 'click');
    const editor = () => view.byLabel('Prompt for Important') as HTMLTextAreaElement;
    expect(button(view, 'Save Prompt').disabled).toBe(true);
    typeInto(editor(), 'my own');
    expect(view.container.textContent).toContain('Prompt not saved');
    api.ai.upsertCategoryDefinition.mockResolvedValueOnce({ success: false, error: 'Could not save the category.' });
    fire(button(view, 'Save Prompt'), 'click');
    await settle();
    expect(alert(view)).toBe('Could not save the category.');
    expect(editor().value).toBe('my own');

    api.ai.getCategoryDefinitions.mockResolvedValue({ success: true, data: [{ ...IMPORTANT, isEnabled: false }, TRAVEL] });
    fire(button(view, 'Save Prompt'), 'click');
    await settle();
    expect(api.ai.upsertCategoryDefinition).toHaveBeenLastCalledWith({ ...IMPORTANT, isEnabled: false, prompt: 'my own' });
    expect(view.container.textContent).not.toContain('Prompt not saved');
    expect(editor().value).toBe('my own');
    // Typed back to what is stored: nothing left to save.
    typeInto(editor(), 'x');
    typeInto(editor(), 'my own');
    expect(button(view, 'Save Prompt').disabled).toBe(true);
  });

  it.each<[string, () => void, string]>([
    ['it was deleted meanwhile', () => api.ai.getCategoryDefinitions.mockResolvedValue({ success: true, data: [TRAVEL] }), 'This category no longer exists.'],
    ['the categories cannot be read', () => api.ai.getCategoryDefinitions.mockResolvedValue({ success: false, error: 'Could not load your categories.' }), 'Could not load your categories.'],
    ['main does not answer', () => api.ai.upsertCategoryDefinition.mockRejectedValue(new Error('gone')), 'Could not save the category.'],
  ])('says why a prompt was not stored when %s', async (_what, arrange, sentence) => {
    const view = await open();
    fire(view.byLabel('Edit the prompt of Important'), 'click');
    typeInto(view.byLabel('Prompt for Important'), 'my own');
    arrange();
    fire(button(view, 'Save Prompt'), 'click');
    await settle();
    expect(alert(view)).toBe(sentence);
    expect(view.container.textContent).toContain('Prompt not saved');
  });

  // Breaks: someone whose built-in category was overwritten cannot get it back, or loses
  // their own prompt to a slip of the mouse.
  it('restores a built-in category after asking', async () => {
    const view = await open();
    fire(view.byLabel('Edit the prompt of Important'), 'click');
    typeInto(view.byLabel('Prompt for Important'), 'my own');
    requestConfirm.mockResolvedValueOnce(false);
    fire(button(view, 'Restore original'), 'click');
    await settle();
    expect(api.ai.restoreCategoryDefinition).not.toHaveBeenCalled();
    api.ai.restoreCategoryDefinition.mockResolvedValueOnce({ success: true, data: { ...IMPORTANT, prompt: 'as shipped' } });
    fire(button(view, 'Restore original'), 'click');
    await settle();
    expect(api.ai.restoreCategoryDefinition).toHaveBeenCalledExactlyOnceWith('important');
    expect((view.byLabel('Prompt for Important') as HTMLTextAreaElement).value).toBe('as shipped');
    fire(button(view, 'Close'), 'click');
    fire(view.byLabel('Edit the prompt of Travel plans'), 'click');
    expect(button(view, 'Restore original')).toBeUndefined(); // the user's own has no original
  });

  // Breaks: a category disappears from the list although main still has it, or a click on
  // the bin deletes it at once.
  it('deletes only after asking, and only what main deleted', async () => {
    const view = await open();
    expect(view.byLabel('Delete Important')).toBeNull();
    requestConfirm.mockResolvedValueOnce(false);
    fire(view.byLabel('Delete Travel plans'), 'click');
    await settle();
    expect(api.ai.deleteCategoryDefinition).not.toHaveBeenCalled();
    api.ai.deleteCategoryDefinition.mockResolvedValueOnce({ success: false, error: 'Could not delete the category.' });
    fire(view.byLabel('Delete Travel plans'), 'click');
    await settle();
    expect(alert(view)).toBe('Could not delete the category.');
    expect(view.byLabel('Delete Travel plans')).not.toBeNull();
    fire(view.byLabel('Delete Travel plans'), 'click');
    await settle();
    expect(alert(view)).toBeNull();
    expect(view.container.textContent).not.toContain('Travel plans');
  });

  // Breaks: a switch shows a category as off while the AI still uses it.
  it('moves the switch only when main stored it', async () => {
    const view = await open();
    const box = () => view.byLabel('Use Important') as HTMLInputElement;
    api.ai.toggleCategoryDefinition.mockRejectedValueOnce(new Error('gone'));
    toggle(box());
    await settle();
    expect(box().checked).toBe(true);
    expect(alert(view)).toBe('Could not save the category.');
    toggle(box());
    await settle();
    expect(api.ai.toggleCategoryDefinition).toHaveBeenLastCalledWith('important', false);
    expect(box().checked).toBe(false);
  });

  // Breaks: categories that could not be read look like "you have no categories".
  it.each<[string, () => void]>([
    ['refuses', () => api.ai.getCategoryDefinitions.mockResolvedValue({ success: false, error: 'Could not load your categories.' })],
    ['does not answer', () => api.ai.getCategoryDefinitions.mockRejectedValue(new Error('gone'))],
  ])('says so when main %s to list them', async (_what, arrange) => {
    arrange();
    expect(alert((await mount([PROVIDER])).view)).toBe('Could not load your categories.');
  });
});
