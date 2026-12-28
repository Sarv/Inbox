// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentTab } from '../../../../../../src/components/settings/ai/AgentTab';
import { AGENT_CONFIG_KEY, AI_ASSIST_CHANGED_EVENT, isAIAssistEnabled, loadAgentSettings, saveAgentSettings } from '../../../../../../src/services/agent-settings';
import { cleanup, fire, render, typeInto } from '../../../../../helpers/render';

// The Email Agent page holds the AI Assist switch. What breaks if this goes red: "off"
// does not survive a restart and mail is sent to the AI provider again, or merely opening
// the page writes the settings and restarts background work.

const setConfig = vi.fn(async (_config: Record<string, unknown>) => ({ success: true }));
const aiSecrets = { list: vi.fn(), set: vi.fn(), delete: vi.fn() };

beforeEach(() => {
  localStorage.clear();
  setConfig.mockClear();
  (window as any).electronAPI = {
    agent: { setConfig, setEnabled: vi.fn(async () => ({ success: true })) },
    ai: { listPromptTemplates: async () => ({ success: true, data: [] }) },
    aiSecrets,
  };
  aiSecrets.list.mockReset().mockResolvedValue({ success: true, data: [] });
  aiSecrets.set.mockReset().mockResolvedValue({ success: true });
  aiSecrets.delete.mockReset().mockResolvedValue({ success: true });
});
afterEach(() => { cleanup(); delete (window as any).electronAPI; });

const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });
const toggles = (view: ReturnType<typeof render>) => view.all('input[type="checkbox"]') as HTMLInputElement[];

describe('AgentTab', () => {
  // Regression: the tab wrote localStorage itself, without the version stamp, and the
  // next launch turned AI Assist back on.
  it('switching AI Assist off is kept after a restart, on an install that never stored settings', async () => {
    const heard = vi.fn();
    window.addEventListener(AI_ASSIST_CHANGED_EVENT, heard);
    const view = render(<AgentTab aiProviders={[{ id: 'p' }]} />);
    fire(toggles(view)[0]!, 'click');
    await settle();
    // What the next launch reads.
    expect(isAIAssistEnabled()).toBe(false);
    expect(isAIAssistEnabled()).toBe(false);
    // Breaks: the rest of the window (the background split, contact review) keeps running.
    expect(heard).toHaveBeenCalled();
    // Breaks: main never hears it and keeps sorting until the next launch.
    expect(setConfig).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
    window.removeEventListener(AI_ASSIST_CHANGED_EVENT, heard);
  });

  // Regression (live test, note 70): opening the page saved the settings and pushed them to main.
  it('opening the page saves nothing and sends nothing', async () => {
    const view = render(<AgentTab aiProviders={[{ id: 'p' }]} />);
    await settle();
    expect(view.container.textContent).toContain('AI Assist');
    expect(setConfig).not.toHaveBeenCalled();
    expect(localStorage.getItem(AGENT_CONFIG_KEY)).toBeNull();
  });

  // Breaks: the setting promises answers to everybody, while strangers only ever get a draft.
  it('says who "Auto-send" answers and who always gets a draft', () => {
    const view = render(<AgentTab aiProviders={[{ id: 'p' }]} />);
    expect(view.container.textContent).toMatch(/only to the sender, and only if you have written to them before; forwarding mail to them does not count\. Only mail that arrives from now on is answered; older mail, and mail that is more than a day old when it reaches this app, gets a draft at most\. Someone you never wrote to, a reply to everybody, a reply that would go to another address than the sender's, and a reply for which the AI looked up other mail always get a draft for you to check\. Mail that failed sender authentication is never answered this way, and normally gets no draft either: answer it yourself\./);
  });

  // Breaks: the page promises an "AI search" the app does not have.
  it('names only what the user can start with AI Assist off', () => {
    const { textContent } = render(<AgentTab aiProviders={[{ id: 'p' }]} />).container;
    expect(textContent).toContain('What you start yourself still works: the Inbox Agent, Polish and summaries.');
    expect(textContent).not.toMatch(/AI search/i);
  });

  // Breaks: a screen reader says "checkbox" or "slider, 70" and never which setting it
  // is; among them the switch that lets the app send mail by itself.
  it('every switch, slider and field says which setting it is', () => {
    const view = render(<AgentTab aiProviders={[{ id: 'p' }]} />);
    fire(view.byLabel('Web search while drafting')!, 'click'); // asks for the key
    const names = view.all('input').map((input) => input.getAttribute('aria-label') ?? '');
    expect(names).toEqual(expect.arrayContaining([
      'AI Assist', 'Auto-send confident replies', 'Suggestion confidence', 'Max autonomous actions per hour', 'Test mode',
      'Tavily key', 'Never mark read or archive mail from', 'Never draft replies to',
    ]));
    expect(new Set(names).size).toBe(names.length);
    expect(names).not.toContain('');
    // Spoken as shown, "70%", not as the raw 0.7.
    expect(view.byLabel('Suggestion confidence')!.getAttribute('aria-valuetext')).toMatch(/^\d+%$/);
  });

  // Breaks: every other choice on the page is lost at the next launch.
  it('stores each other choice through the same writer', async () => {
    const view = render(<AgentTab aiProviders={[{ id: 'p' }]} />);
    const before = loadAgentSettings();
    fire(toggles(view)[1]!, 'click');
    await settle();
    const after = loadAgentSettings();
    expect(after).not.toEqual(before);
    expect(after.enabled).toBe(true);
    expect(setConfig).toHaveBeenCalledTimes(1);
  });
});

describe('the web search key', () => {
  const KEY = 'tvly-1234567890';
  const settled = () => act(async () => { await settle(); });
  const button = (view: ReturnType<typeof render>, text: string) => view.all('button').find((b) => b.textContent!.trim() === text)!;
  const open = async () => {
    const view = render(<AgentTab aiProviders={[{ id: 'p' }]} />);
    await settled();
    return view;
  };
  const typeKey = (view: ReturnType<typeof render>) => typeInto(view.byLabel('Tavily key'), ` ${KEY} `);

  // Breaks: the key the user types is stored in readable form in the window's settings,
  // or part of it is shown on the page to whoever looks over their shoulder.
  it('goes to main, and neither the settings nor the page ever hold it', async () => {
    const view = await open();
    fire(view.byLabel('Web search while drafting')!, 'click');
    typeKey(view);
    fire(button(view, 'Save & enable'), 'click');
    await settled();
    expect(aiSecrets.set).toHaveBeenCalledExactlyOnceWith('web-search:tavily', KEY, 'https://api.tavily.com/search');
    expect(loadAgentSettings()).toMatchObject({ searchWebEnabled: true, tavilyApiKey: '' });
    expect(JSON.stringify([...Object.values(localStorage), setConfig.mock.calls])).not.toContain('tvly-');
    expect(view.container.innerHTML).not.toContain('tvly-1');
    expect(view.container.textContent).toContain('Your Tavily key is saved.');
  });

  // Breaks: web search shows as on although no key was stored (a Linux computer without a
  // keyring), and the user never learns why replies have no facts.
  it('stays off, with the reason, when the key cannot be saved', async () => {
    aiSecrets.set.mockResolvedValue({ success: false, error: 'A system keyring is required.' });
    const view = await open();
    fire(view.byLabel('Web search while drafting')!, 'click');
    typeKey(view);
    fire(button(view, 'Save & enable'), 'click');
    await settled();
    expect(view.find('[role="alert"]')!.textContent).toBe('A system keyring is required.');
    expect(loadAgentSettings().searchWebEnabled).toBe(false);
    expect(view.byLabel('Tavily key')).not.toBeNull(); // still there to try again
    fire(button(view, 'Cancel'), 'click');
    expect(view.find('[role="alert"]')).toBeNull();
  });

  // Breaks: a saved key has to be typed again to switch web search on, or "Remove key"
  // says it is gone while main still has it.
  it('is used and removed without being shown', async () => {
    aiSecrets.list.mockResolvedValue({ success: true, data: ['web-search:tavily'] });
    const view = await open();
    fire(view.byLabel('Web search while drafting')!, 'click');
    expect(loadAgentSettings().searchWebEnabled).toBe(true);
    aiSecrets.delete.mockResolvedValueOnce({ success: false, error: 'Try again in a moment.' });
    fire(button(view, 'Remove key'), 'click');
    await settled();
    expect(view.find('[role="alert"]')!.textContent).toBe('Try again in a moment.');
    expect(view.container.textContent).toContain('Your Tavily key is saved.');
    fire(button(view, 'Remove key'), 'click');
    await settled();
    expect(aiSecrets.delete).toHaveBeenCalledWith('web-search:tavily');
    expect(loadAgentSettings().searchWebEnabled).toBe(false);
    expect(view.container.textContent).not.toContain('Your Tavily key is saved');
  });

  // Breaks: a setting changed while main stores the key springs back.
  it('keeps a setting changed meanwhile', async () => {
    let done!: (answer: { success: boolean }) => void;
    aiSecrets.set.mockReturnValue(new Promise((resolve) => { done = resolve; }));
    const view = await open();
    fire(view.byLabel('Web search while drafting')!, 'click');
    typeKey(view);
    fire(button(view, 'Save & enable'), 'click');
    fire(view.byLabel('Test mode')!, 'click');
    done({ success: true });
    await settled();
    expect(loadAgentSettings()).toMatchObject({ testMode: true, searchWebEnabled: true });
  });

  // Breaks: a key an older version could not move looks protected, or cannot be removed on
  // a computer without protected storage.
  it('says that a key from an older version is not protected, and removes it from the settings alone', async () => {
    saveAgentSettings({ ...loadAgentSettings(), searchWebEnabled: true, tavilyApiKey: KEY });
    aiSecrets.delete.mockResolvedValue({ success: false, error: 'A system keyring is required.' });
    const view = await open();
    expect(view.container.textContent).toContain('without protection');
    fire(button(view, 'Remove key'), 'click');
    await settled();
    expect(loadAgentSettings()).toMatchObject({ searchWebEnabled: false, tavilyApiKey: '' });
  });

  // Breaks: web search is on without any key, and the page shows nothing wrong. While the
  // key store does not answer, nothing is claimed.
  it('says when web search is on without a key, not when it could not ask', async () => {
    saveAgentSettings({ ...loadAgentSettings(), searchWebEnabled: true });
    const view = await open();
    expect(view.container.textContent).toContain('No Tavily key is saved on this computer');
    fire(button(view, 'Enter a key'), 'click');
    expect(view.byLabel('Tavily key')).not.toBeNull();
    cleanup();
    aiSecrets.list.mockResolvedValue({ success: false });
    expect((await open()).container.textContent).not.toContain('No Tavily key');
  });
});
