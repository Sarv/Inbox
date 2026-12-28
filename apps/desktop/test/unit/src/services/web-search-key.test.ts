import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { AGENT_CONFIG_KEY, DEFAULT_AGENT_SETTINGS, loadAgentSettings, saveAgentSettings } from '../../../../src/services/agent-settings';
import { hydrateAiSecrets } from '../../../../src/services/ai-service';
import { isWebSearchKeySaved, removeWebSearchKey, saveWebSearchKey } from '../../../../src/services/web-search-key';

// The user's web search key used to lie in the window's settings in readable form. What
// breaks if this file goes red: it stays there, or it is deleted there although main
// could not store it, and the user has to find their key again.

const KEY = 'tvly-1234567890';
const store = new Map<string, string>();
const aiSecrets = { list: vi.fn(), set: vi.fn(), delete: vi.fn(), revert: vi.fn() };
let logs: CapturedLogs;

beforeEach(() => {
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
  store.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal('window', { electronAPI: { aiSecrets }, dispatchEvent: vi.fn() });
  aiSecrets.list.mockReset().mockResolvedValue({ success: true, data: [] });
  aiSecrets.set.mockReset().mockResolvedValue({ success: true });
  aiSecrets.delete.mockReset().mockResolvedValue({ success: true });
});
afterEach(() => {
  logs.stop();
  expect(logs.containing(KEY)).toEqual([]); // the key never reaches app.log
  vi.unstubAllGlobals();
});

const stored = () => JSON.parse(store.get(AGENT_CONFIG_KEY)!) as Record<string, unknown>;
const olderVersion = () => saveAgentSettings({ ...DEFAULT_AGENT_SETTINGS, searchWebEnabled: true, testMode: true, tavilyApiKey: KEY });

describe('the key an older version left in the settings', () => {
  // Breaks: the key stays readable in the app's folder for good, or a setting is lost
  // while it is moved.
  it('goes to main at the next launch, once, and leaves the settings', async () => {
    olderVersion();
    await hydrateAiSecrets();
    expect(aiSecrets.set).toHaveBeenCalledExactlyOnceWith('web-search:tavily', KEY, 'https://api.tavily.com/search');
    expect(store.get(AGENT_CONFIG_KEY)).not.toContain(KEY);
    expect(stored()).toMatchObject({ searchWebEnabled: true, testMode: true, tavilyApiKey: '' });
    await hydrateAiSecrets();
    expect(aiSecrets.set).toHaveBeenCalledTimes(1);
  });

  // Breaks: a Linux computer without a keyring, or a locked keychain, costs the user the key.
  it.each<[string, () => void]>([
    ['refuses it', () => aiSecrets.set.mockResolvedValue({ success: false, error: 'A system keyring is required.' })],
    ['does not answer', () => aiSecrets.set.mockRejectedValue(new Error(`lost ${KEY}`))],
    ['is not there', () => { (window as any).electronAPI = undefined; }],
  ])('stays where it is when main %s, and is tried again', async (_what, fail) => {
    olderVersion();
    fail();
    await hydrateAiSecrets();
    expect(loadAgentSettings().tavilyApiKey).toBe(KEY);
    (window as any).electronAPI = { aiSecrets };
    aiSecrets.set.mockReset().mockResolvedValue({ success: true });
    await hydrateAiSecrets();
    expect(loadAgentSettings().tavilyApiKey).toBe('');
  });

  // Breaks: a setting changed in that moment is undone, or a key typed meanwhile is lost.
  it('keeps what the user changed while it was being moved', async () => {
    olderVersion();
    aiSecrets.set.mockImplementation(async () => { saveAgentSettings({ ...loadAgentSettings(), enabled: false, tavilyApiKey: 'tvly-newer' }); return { success: true }; });
    await hydrateAiSecrets();
    expect(stored()).toMatchObject({ enabled: false, tavilyApiKey: 'tvly-newer' });
  });

  // Breaks: a fresh install, or one without a key, has settings written that the user never
  // chose; settings that cannot be read are replaced.
  it.each([[undefined], [JSON.stringify({ ...DEFAULT_AGENT_SETTINGS })], ['{"tavilyApiKey":']])('changes nothing without a key to move (%s)', async (value) => {
    if (value !== undefined) store.set(AGENT_CONFIG_KEY, value);
    store.set('sarvinbox-agent-config-version', '4');
    await hydrateAiSecrets();
    expect(aiSecrets.set).not.toHaveBeenCalled();
    expect(store.get(AGENT_CONFIG_KEY)).toBe(value);
  });

  // Breaks: storage that throws here stops the AI providers from loading at launch.
  it('does not stop the start when the settings cannot be reached', async () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); } });
    await expect(hydrateAiSecrets()).resolves.toBeUndefined();
    expect(aiSecrets.list).toHaveBeenCalled();
  });
});

// Breaks: at the first launch without a keyring, the AI keys an old version kept in the
// settings are deleted although main could not store them.
it('keeps a provider key an old version left when main cannot take it', async () => {
  const provider = (id: string, apiKey: string) => ({ id, name: id, type: 'openai', apiKey, model: 'm', isDefault: false });
  const keys = () => (JSON.parse(store.get('sarvinbox-ai-settings')!) as { providers: Array<{ apiKey: string }> }).providers.map((p) => p.apiKey);
  store.set('sarvinbox-ai-settings', JSON.stringify({ providers: [provider('p1', 'sk-one'), provider('p2', 'sk-two'), provider('p3', '')] }));
  aiSecrets.set.mockImplementation(async (id: string) => ({ success: id === 'p1' }));
  await hydrateAiSecrets();
  expect(keys()).toEqual(['', 'sk-two', '']);
  aiSecrets.set.mockResolvedValue({ success: true });
  await hydrateAiSecrets();
  expect(keys()).toEqual(['', '', '']);
  expect(aiSecrets.set.mock.calls.map(([id]) => id)).toEqual(['p1', 'p2', 'p2']);
  expect(logs.lines.filter((line) => line.includes('sk-'))).toEqual([]);
});

describe('what the settings page asks', () => {
  // Breaks: the page shows the key, or says "no key" when it simply could not ask.
  it('learns only that a key is saved, and tells "none" from "not known"', async () => {
    expect(await isWebSearchKeySaved()).toBe(false);
    aiSecrets.list.mockResolvedValue({ success: true, data: ['p1', 'web-search:tavily'] });
    expect(await isWebSearchKeySaved()).toBe(true);
    aiSecrets.list.mockResolvedValue({ success: false });
    expect(await isWebSearchKeySaved()).toBeNull();
    aiSecrets.list.mockRejectedValue(new Error('gone'));
    expect(await isWebSearchKeySaved()).toBeNull();
  });

  // Breaks: a key that was not stored is reported as saved, with no word about why.
  it('hands on why a key was not saved or removed', async () => {
    expect(await saveWebSearchKey(KEY)).toEqual({ ok: true });
    expect(await removeWebSearchKey()).toEqual({ ok: true });
    aiSecrets.set.mockResolvedValue({ success: false, error: 'A system keyring is required.' });
    aiSecrets.delete.mockResolvedValue({ success: false });
    expect(await saveWebSearchKey(KEY)).toEqual({ ok: false, error: 'A system keyring is required.' });
    expect(await removeWebSearchKey()).toEqual({ ok: false, error: 'The key could not be removed. Try again.' });
  });
});
