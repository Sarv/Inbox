import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGENT_CONFIG_KEY,
  DEFAULT_AGENT_SETTINGS,
  isAIAssistEnabled,
  isStoredOrderChosen,
  loadAgentSettings,
  pushAgentSettingsNotReady,
  pushAgentSettingsToBackend,
  pushAgentSettingsToBackendStrict,
  saveAgentSettings,
} from '../../../../src/services/agent-settings';

// AI Assist is the ONE switch that decides whether new mail is sent to the AI
// provider for sorting. The renderer's copy is the source of truth: it is sent
// to the main process at every launch and on every change. What breaks if this
// suite goes red: an "off" the app can no longer read comes back "on" and mail
// is sent again; a fresh install stops sorting after the user connects a
// provider; or a restart forgets the user's choice.

const VERSION_KEY = 'sarvinbox-agent-config-version';
const store = new Map<string, string>();
const setConfig = vi.fn(async (_cfg: Record<string, unknown>): Promise<{ success: boolean; error?: string }> => ({ success: true }));

beforeEach(() => {
  store.clear();
  setConfig.mockClear();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  };
  (globalThis as any).window = { electronAPI: { agent: { setConfig } } };
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  delete (globalThis as any).localStorage;
  delete (globalThis as any).window;
  vi.restoreAllMocks();
});

/** A config as this version of the app stores it. */
const saved = (patch: Record<string, unknown>) => {
  store.set(VERSION_KEY, '4');
  store.set(AGENT_CONFIG_KEY, JSON.stringify({ ...DEFAULT_AGENT_SETTINGS, ...patch }));
};

describe('loadAgentSettings — nothing stored', () => {
  // Breaks: connecting a provider no longer turns sorting on by itself. The
  // user connects one for exactly this, so a fresh install starts with it ON.
  it('starts with AI Assist on and writes nothing', () => {
    expect(loadAgentSettings().enabled).toBe(true);
    expect(isAIAssistEnabled()).toBe(true);
    expect(store.size).toBe(0);
  });

  // Regression: a first-run explicit "off" was mistaken for the legacy
  // default-off and flipped on by the next read, undoing onboarding Skip.
  it('keeps an explicitly saved fresh-install off choice disabled on later reads', () => {
    const settings = loadAgentSettings();
    saveAgentSettings({ ...settings, enabled: false });
    expect(store.get(VERSION_KEY)).toBe('4');
    expect(loadAgentSettings().enabled).toBe(false);
    expect(isAIAssistEnabled()).toBe(false);
  });
});

describe('the order of the inbox', () => {
  // Breaks: a new profile that connects AI finds its inbox in score order, with
  // new mail in the middle of the page and nothing on screen saying why.
  it('is newest first on a new profile, also once AI Assist is saved as on', () => {
    saveAgentSettings({ ...loadAgentSettings(), enabled: true });
    expect(loadAgentSettings().autoPrioritize).toBe(false);
  });

  // Breaks: people who chose priority order find newest first at the next launch.
  it('keeps the priority order the user chose', () => {
    saved({ autoPrioritize: true });
    expect(isStoredOrderChosen()).toBe(true);
    expect(loadAgentSettings().autoPrioritize).toBe(true);
    expect(loadAgentSettings().autoPrioritize).toBe(true);
  });

  // Breaks: an install from before "Sort by" existed keeps the priority order it
  // had by default, and new mail is missing from the top of All Inboxes.
  it.each([[undefined], ['2'], ['3']])('puts an old default back to newest first, once (version %s)', (version) => {
    if (version) store.set(VERSION_KEY, version);
    store.set(AGENT_CONFIG_KEY, JSON.stringify({ ...DEFAULT_AGENT_SETTINGS, autoPrioritize: true }));
    expect(isStoredOrderChosen()).toBe(false);
    expect(loadAgentSettings().autoPrioritize).toBe(false);
    expect(store.get(VERSION_KEY)).toBe('4');
    // From here on it is the user's own.
    saveAgentSettings({ ...loadAgentSettings(), autoPrioritize: true });
    expect(loadAgentSettings().autoPrioritize).toBe(true);
  });
});

describe('loadAgentSettings — a readable choice', () => {
  // Breaks: a restart forgets that the user switched AI Assist off (or on).
  it('reads back the stored switch', () => {
    saved({ enabled: false });
    expect(isAIAssistEnabled()).toBe(false);
    saved({ enabled: true });
    expect(isAIAssistEnabled()).toBe(true);
  });

  // Breaks: an "off" the Email Agent tab stored without a version stamp (every build
  // up to 1.5.4) is taken for an old default and comes back on at the next launch.
  it.each([[undefined], ['1'], ['2']])('keeps a stored "off" as off, whatever its version stamp (%s)', (version) => {
    if (version) store.set(VERSION_KEY, version);
    store.set(AGENT_CONFIG_KEY, JSON.stringify({ enabled: false }));
    expect(isAIAssistEnabled()).toBe(false);
    expect(isAIAssistEnabled()).toBe(false);
    expect(JSON.parse(store.get(AGENT_CONFIG_KEY)!).enabled).toBe(false);
  });

  // Breaks: automatic mark-as-read stays on for the installs that got it by default, or
  // is switched off again and again after the user turned it on themselves.
  it('turns automatic mark-as-read off once, then honours the user', () => {
    store.set(VERSION_KEY, '2');
    store.set(AGENT_CONFIG_KEY, JSON.stringify({ ...DEFAULT_AGENT_SETTINGS, autoRead: true, autoTriage: true }));
    expect(loadAgentSettings()).toMatchObject({ autoRead: false, autoTriage: true, enabled: true });
    expect(store.get(VERSION_KEY)).toBe('4');
    saveAgentSettings({ ...loadAgentSettings(), autoRead: true });
    expect(loadAgentSettings().autoRead).toBe(true);
  });

  // Breaks: the update that ends the old list order also switches off the automatic
  // mark-as-read the user turned on after its own one-time reset.
  it('leaves automatic mark-as-read alone when only the order is reset', () => {
    store.set(VERSION_KEY, '3');
    store.set(AGENT_CONFIG_KEY, JSON.stringify({ ...DEFAULT_AGENT_SETTINGS, autoRead: true, autoPrioritize: true }));
    expect(loadAgentSettings()).toMatchObject({ autoRead: true, autoPrioritize: false });
  });

  // Breaks: the version is stamped although the settings could not be written, and the old
  // "on" is then taken for the user's choice for good.
  it('stamps the version only after the settings are stored', () => {
    store.set(VERSION_KEY, '2');
    store.set(AGENT_CONFIG_KEY, JSON.stringify({ ...DEFAULT_AGENT_SETTINGS, autoRead: true }));
    const write = globalThis.localStorage.setItem;
    globalThis.localStorage.setItem = (key: string, value: string) => {
      if (key === AGENT_CONFIG_KEY) throw new Error('Storage full');
      write(key, value);
    };
    expect(loadAgentSettings().autoRead).toBe(false);
    expect(store.get(VERSION_KEY)).toBe('2');
  });

  // Breaks: a fresh install marks mail as read by itself.
  it('starts with automatic mark-as-read off', () => {
    expect(loadAgentSettings().autoRead).toBe(false);
  });

  // The removed "Smart Email Categorization" switch was never read by the
  // pipeline. Its stored value must not start meaning anything now: AI Assist
  // alone decides, and connecting a provider keeps sorting on (the product
  // decision for this change: no migration turns AI Assist off).
  it('ignores a stored value of the removed Categorization switch', () => {
    store.set('sarvinbox-ai-features', JSON.stringify([{ id: 'email-categorization', enabled: false }]));
    expect(isAIAssistEnabled()).toBe(true);
  });
});

describe('loadAgentSettings — stored but unreadable fails closed', () => {
  // Each is a value that is present but cannot be read as the user's choice.
  // Reading any of them as the default ("on") would resume sending mail that
  // the user may have switched off. Nothing is written back over it either.
  it.each([
    ['broken JSON', '{"enabled":fal'],
    ['an empty string', ''],
    ['null', 'null'],
    ['an array', '[false]'],
    ['a string', '"off"'],
    ['enabled as the string "false"', JSON.stringify({ ...DEFAULT_AGENT_SETTINGS, enabled: 'false' })],
    ['enabled as a number', JSON.stringify({ ...DEFAULT_AGENT_SETTINGS, enabled: 0 })],
  ])('%s: AI Assist is off', (_label, raw) => {
    store.set(AGENT_CONFIG_KEY, raw);
    expect(isAIAssistEnabled()).toBe(false);
    expect(loadAgentSettings()).toEqual({ ...DEFAULT_AGENT_SETTINGS, enabled: false });
    expect(store.get(AGENT_CONFIG_KEY)).toBe(raw);
  });

  // Breaks: a storage that throws (blocked, private mode) reads as "on".
  it('a storage that throws: AI Assist is off', () => {
    (globalThis as any).localStorage = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(isAIAssistEnabled()).toBe(false);
  });

  // Breaks: the one-time migration writes the defaults over a config it could not read.
  it('does not run the migration on an unreadable config', () => {
    store.set(AGENT_CONFIG_KEY, '{"enabled":fal');
    expect(isAIAssistEnabled()).toBe(false);
    expect(store.has(VERSION_KEY)).toBe(false);
  });
});

describe('pushAgentSettingsToBackend', () => {
  // Breaks: the launch push tells the main process "on" for a store it could
  // not read, and main starts sending mail (it trusts the renderer's push).
  it('sends AI Assist OFF to main when the stored settings are unreadable', () => {
    store.set(AGENT_CONFIG_KEY, 'null');
    pushAgentSettingsToBackend();
    expect(setConfig).toHaveBeenCalledTimes(1);
    expect(setConfig.mock.calls[0][0]).toMatchObject({ enabled: false });
  });

  // Breaks: main never learns the user's stored "off" at launch.
  it('sends the stored choice to main', () => {
    saved({ enabled: false, neverAutoReplyTo: 'a@x.test, b@x.test' });
    pushAgentSettingsToBackend();
    expect(setConfig.mock.calls[0][0]).toMatchObject({ enabled: false, neverAutoReplyTo: ['a@x.test', 'b@x.test'] });
  });
});

describe('pushAgentSettingsNotReady', () => {
  // Breaks: while the app starts or reconnects main is told "off" and closes the mail
  // that arrives meanwhile as "AI is off", so it is never sorted.
  it('says "wait", never "off", and a later push ends the wait', async () => {
    saved({ enabled: true });
    pushAgentSettingsNotReady();
    expect(setConfig.mock.calls).toEqual([[{ assistReady: false }]]);
    pushAgentSettingsToBackend();
    expect(setConfig.mock.calls[1][0]).toMatchObject({ enabled: true, assistReady: true });
  });

  // Breaks: a missing bridge or a refused message throws inside App's start effect.
  it('never throws', async () => {
    setConfig.mockRejectedValueOnce(new Error('IPC disconnected'));
    expect(() => pushAgentSettingsNotReady()).not.toThrow();
    await Promise.resolve();
    (globalThis as any).window = {};
    expect(() => pushAgentSettingsNotReady()).not.toThrow();
  });
});

describe('explicit onboarding settings persistence', () => {
  // Regression: best-effort settings writes must not silently complete a
  // first-run wizard when its explicit enable/skip choice cannot be saved.
  it('propagates storage failures only for a strict settings save', () => {
    globalThis.localStorage.setItem = () => { throw new Error('Storage full'); };
    expect(() => saveAgentSettings(DEFAULT_AGENT_SETTINGS)).not.toThrow();
    expect(() => saveAgentSettings(DEFAULT_AGENT_SETTINGS, { strict: true })).toThrow('Storage full');
  });

  // Regression: strict and boot pushes must send the same canonical deny-lists.
  it('awaits a successful native response with the shared transformed payload', async () => {
    const settings = { ...DEFAULT_AGENT_SETTINGS, enabled: false, neverAutoDeleteFrom: ' a@x.test, , b@x.test ', neverAutoReplyTo: 'c@x.test' };
    await pushAgentSettingsToBackendStrict(settings);
    expect(setConfig).toHaveBeenCalledWith(expect.objectContaining({ enabled: false,
      neverAutoDeleteFrom: ['a@x.test', 'b@x.test'], neverAutoReplyTo: ['c@x.test'] }));
  });

  // Regression: a native success:false result must remain an actionable failure.
  it.each([false, true])('rejects a failed native save with an actionable error (has error=%s)', async (hasError) => {
    setConfig.mockResolvedValueOnce(hasError ? { success: false, error: 'Pipeline storage unavailable' } : { success: false });
    await expect(pushAgentSettingsToBackendStrict(DEFAULT_AGENT_SETTINGS)).rejects.toThrow(hasError ? 'Pipeline storage unavailable' : 'could not save AI settings');
  });

  // Regression: an absent bridge or IPC rejection must not claim the pipeline accepted consent.
  it('rejects when the native bridge is missing or the IPC request rejects', async () => {
    setConfig.mockRejectedValueOnce(new Error('IPC disconnected'));
    await expect(pushAgentSettingsToBackendStrict(DEFAULT_AGENT_SETTINGS)).rejects.toThrow('IPC disconnected');
    delete (globalThis as { window?: Window }).window;
    await expect(pushAgentSettingsToBackendStrict(DEFAULT_AGENT_SETTINGS)).rejects.toThrow('native app connection is unavailable');
  });
});
