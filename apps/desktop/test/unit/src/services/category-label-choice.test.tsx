// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentTab } from '../../../../src/components/settings/ai/AgentTab';
import { SETTINGS_KEY, SETTINGS_WRITTEN_EVENT } from '../../../../src/config/inbox-types';
import { AGENT_CONFIG_KEY, loadAgentSettings, pushCategoryLabelSetting, saveAgentSettings } from '../../../../src/services/agent-settings';
import { saveCategoryLabelChoice, useCategoryLabelChoice } from '../../../../src/services/category-label-choice';
import { cleanup, fire, render } from '../../../helpers/render';

/**
 * The mirror choice: stored and sent to main in one step.
 *
 * What breaks if this file goes red: the switch in Settings shows one thing and
 * main does another. Labels appear on the user's mail server after they turned
 * mirroring off, or while AI Assist is off.
 */

const setCategoryLabels = vi.fn(async (_cfg: { enabled: boolean; folderMode: string }) => ({ success: true }));
const lastPush = () => setCategoryLabels.mock.calls.at(-1)?.[0];
const stored = () => JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null');
const aiAssist = (enabled: boolean) => saveAgentSettings({ ...loadAgentSettings(), enabled });

beforeEach(() => {
  localStorage.clear();
  (window as unknown as { electronAPI: unknown }).electronAPI = { agent: { setCategoryLabels } };
  aiAssist(true);
  setCategoryLabels.mockClear();
});
afterEach(() => {
  cleanup();
  window.removeEventListener('sarvinbox:ai-assist-changed', pushCategoryLabelSetting);
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('saveCategoryLabelChoice', () => {
  // Breaks if leaving Settings with Discard can bring the old choice back.
  it('stores the choice beside every other setting and tells main', () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ signature: 'Regards', categoryLabels: { enabled: true, folderMode: 'move' } }));
    expect(saveCategoryLabelChoice({ enabled: false, folderMode: 'move' })).toBe(true);
    expect(stored()).toEqual({ signature: 'Regards', categoryLabels: { enabled: false, folderMode: 'move' } });
    expect(lastPush()).toEqual({ enabled: false, folderMode: 'move' });
  });

  // Breaks if a choice made before anything was stored is lost.
  it('works with no settings stored yet', () => {
    expect(saveCategoryLabelChoice({ enabled: true, folderMode: 'copy' })).toBe(true);
    expect(stored()).toEqual({ categoryLabels: { enabled: true, folderMode: 'copy' } });
    expect(lastPush()).toEqual({ enabled: true, folderMode: 'copy' });
  });

  // Breaks if one click throws away every other setting, or if main is told
  // something that is gone at the next launch.
  it.each(['{"signature":"Reg', '[1]', '7'])('writes and sends nothing over settings it cannot read: %s', (raw) => {
    localStorage.setItem(SETTINGS_KEY, raw);
    expect(saveCategoryLabelChoice({ enabled: true, folderMode: 'copy' })).toBe(false);
    expect(localStorage.getItem(SETTINGS_KEY)).toBe(raw);
    expect(setCategoryLabels).not.toHaveBeenCalled();
  });

  // Same, for a store that is full.
  it('reports a write that failed', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } });
    expect(saveCategoryLabelChoice({ enabled: true, folderMode: 'copy' })).toBe(false);
    vi.unstubAllGlobals();
    expect(setCategoryLabels).not.toHaveBeenCalled();
  });
});

describe('pushCategoryLabelSetting', () => {
  // Breaks if a profile that never chose gets folders on its server.
  it.each([null, '{}', '{"categoryLabels":{"folderMode":"copy"}}', '{"categoryLabels":{"enabled":"yes"}}', '{"categoryLabels":7}'])(
    'is off without a stored choice: %s', (raw) => {
      if (raw) localStorage.setItem(SETTINGS_KEY, raw);
      pushCategoryLabelSetting();
      expect(lastPush()).toEqual({ enabled: false, folderMode: 'copy' });
    });

  // Breaks if labels are still made for a user who switched AI Assist off, or
  // do not come back when it is switched on again.
  it('follows AI Assist without a restart, and keeps the stored choice', () => {
    saveCategoryLabelChoice({ enabled: true, folderMode: 'move' });
    aiAssist(false);
    expect(lastPush()).toEqual({ enabled: false, folderMode: 'move' });
    expect(stored().categoryLabels).toEqual({ enabled: true, folderMode: 'move' });
    setCategoryLabels.mockClear();
    aiAssist(true);
    expect(setCategoryLabels.mock.calls).toEqual([[{ enabled: true, folderMode: 'move' }]]); // once, not once per earlier push
  });

  // Regression: the AI Assist switch in Settings, AI, Email Agent stored its
  // choice without telling the window. Labels were still made after it was
  // switched off, and after it was switched on none reached the mail server until
  // the next launch, while Settings called mirroring enabled.
  it('follows the switch the user has, in Settings', async () => {
    const setConfig = vi.fn(async (_config: { enabled: boolean }) => ({ success: true }));
    Object.assign(window.electronAPI, { ai: { listPromptTemplates: async () => ({ success: true, data: [] }) } });
    Object.assign(window.electronAPI.agent, { setConfig });
    localStorage.clear(); // AI Assist is on by default, and nothing is stored about it yet
    saveCategoryLabelChoice({ enabled: true, folderMode: 'copy' });
    const view = render(<AgentTab aiProviders={[{ id: 'p' }]} />);
    const theSwitch = () => view.all('input[type="checkbox"]')[0]!;
    expect(lastPush()).toEqual({ enabled: true, folderMode: 'copy' });

    fire(theSwitch(), 'click');
    expect(lastPush()).toEqual({ enabled: false, folderMode: 'copy' });
    expect(setConfig).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
    expect(loadAgentSettings().enabled).toBe(false); // and it stays off at the next launch
    fire(theSwitch(), 'click');
    expect(lastPush()).toEqual({ enabled: true, folderMode: 'copy' });
    expect(setConfig).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));
  });

  // Breaks if a settings blob that cannot be read stops the app from starting.
  it('does not throw on unreadable settings, a refused call or a missing bridge', async () => {
    localStorage.setItem(SETTINGS_KEY, '{"cat');
    expect(() => pushCategoryLabelSetting()).not.toThrow();
    expect(setCategoryLabels).not.toHaveBeenCalled();
    localStorage.clear();
    setCategoryLabels.mockRejectedValueOnce(new Error('no handler'));
    pushCategoryLabelSetting();
    await Promise.resolve();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    expect(() => pushCategoryLabelSetting()).not.toThrow();
  });
});

describe('useCategoryLabelChoice', () => {
  function Probe() {
    const { enabled, folderMode, aiAssist: ai } = useCategoryLabelChoice();
    return <p>{`${enabled}/${folderMode}/${ai}`}</p>;
  }

  // Breaks if the switch in Settings shows an old choice after another window
  // or the clean-up changed it.
  it('shows the stored choice and AI Assist, kept current', () => {
    const mounted = render(<Probe />);
    const text = () => mounted.container.textContent;
    expect(text()).toBe('false/copy/true');
    act(() => { saveCategoryLabelChoice({ enabled: true, folderMode: 'move' }); });
    expect(text()).toBe('true/move/true');
    act(() => aiAssist(false));
    expect(text()).toBe('true/move/false');
    act(() => { localStorage.setItem(SETTINGS_KEY, '{"broken'); window.dispatchEvent(new Event(SETTINGS_WRITTEN_EVENT)); });
    expect(text()).toBe('false/copy/false');
    expect(localStorage.getItem(AGENT_CONFIG_KEY)).toBeTruthy();
  });
});
