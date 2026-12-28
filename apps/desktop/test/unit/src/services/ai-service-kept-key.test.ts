import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { addValidatedProvider, hydrateAiSecrets, loadAISettings, removeProvider, setDefaultProvider, syncAIProviderToMain, type AIProvider } from '../../../../src/services/ai-service';

// An AI key an old version left in the window's settings goes to main's vault. Main may refuse
// it (Linux without a keyring, a locked keychain). What breaks if this file fails: the key is
// deleted by the next click in Settings, and the user has to find it again at the provider.

const SETTINGS = 'sarvinbox-ai-settings';
let store: Map<string, string>;
let logs: CapturedLogs;
/** Main's key store. `refuses` is a computer whose key store takes nothing. */
let vault: Map<string, string>;
let refuses: boolean;
const setAIConfig = vi.fn();
const changed = vi.fn();

const provider = (id: string, apiKey: string, isDefault = false): AIProvider => ({ id, name: id, type: 'openai', apiKey, model: 'm', isDefault });
const onDisk = () => (JSON.parse(store.get(SETTINGS)!) as { providers: AIProvider[] }).providers;
const keys = () => Object.fromEntries(onDisk().map(p => [p.id, p.apiKey]));
const saved = () => Object.fromEntries(loadAISettings().providers.map(p => [p.id, p.hasStoredKey]));
const settled = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(async () => {
  store = new Map();
  vault = new Map();
  refuses = true;
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, String(v)), removeItem: (k: string) => void store.delete(k) });
  vi.stubGlobal('window', { dispatchEvent: changed, electronAPI: {
    aiSecrets: {
      list: async () => ({ success: true, data: [...vault.keys()], encrypted: !refuses }),
      set: async (id: string, key: string) => { if (refuses) return { success: false, error: 'A system keyring is required.' }; vault.set(id, key); return { success: true, writeId: 1, encrypted: true }; },
      delete: async (id: string) => { vault.delete(id); return { success: true }; },
      revert: async () => ({ success: true }),
    },
    agent: { setAIConfig },
  } });
  setAIConfig.mockReset();
  store.set(SETTINGS, JSON.stringify({ providers: [provider('one', 'sk-one', true), provider('two', 'sk-two')] }));
  await hydrateAiSecrets();
  changed.mockReset();
});
afterEach(() => {
  logs.stop();
  expect(logs.containing('sk-')).toEqual([]); // no key ever reaches app.log
  vi.unstubAllGlobals();
});

describe('a key main refused to take over', () => {
  // Breaks: "Set as default", or removing another provider, deletes the only copy of the key;
  // and the window says a key is saved that main does not have, so every request fails.
  it('stays through later changes in Settings, is not called saved, and still works', async () => {
    setDefaultProvider('two');
    await settled();
    expect(keys()).toEqual({ one: 'sk-one', two: 'sk-two' });
    expect(onDisk().find(p => p.isDefault)?.id).toBe('two');
    expect(saved()).toEqual({ one: false, two: false });
    await syncAIProviderToMain();
    expect(setAIConfig).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: 'two', apiKey: 'sk-two' }));
    removeProvider('one');
    await settled();
    expect(keys()).toEqual({ two: 'sk-two' });
    expect(changed).toHaveBeenCalled();
  });

  // Breaks: once the keyring works the key stays readable in the app's folder for good.
  it('moves at the next save once main takes it, each key once', async () => {
    refuses = false;
    setDefaultProvider('two');
    await settled();
    expect(Object.fromEntries(vault)).toEqual({ one: 'sk-one', two: 'sk-two' });
    expect(keys()).toEqual({ one: '', two: '' });
    expect(saved()).toEqual({ one: true, two: true });
    expect(store.get(SETTINGS)).not.toContain('hasStoredKey');
  });

  // Breaks: a provider removed while its key moves comes back into Settings.
  it('does not bring back a provider removed meanwhile', async () => {
    refuses = false;
    setDefaultProvider('two');
    removeProvider('one');
    await settled();
    expect(keys()).toEqual({ two: '' });
    expect(vault.has('one')).toBe(false);
    expect(saved()).toEqual({ two: true });
  });

  // Breaks: adding or editing one provider deletes another's key; or the replaced key of the
  // edited one stays readable on disk.
  it('stays when another provider is added, and goes when it is replaced', async () => {
    refuses = false;
    const { id: _id, isDefault: _default, ...draft } = provider('', 'sk-new');
    const added = await addValidatedProvider({ ...draft, model: 'other' }, () => true, { createNew: true, makeDefault: false });
    expect(keys()).toEqual({ one: 'sk-one', two: 'sk-two', [added!.id]: '' });
    await addValidatedProvider(draft, () => true, { existingId: 'one', makeDefault: false });
    expect(keys()).toEqual({ one: '', two: 'sk-two', [added!.id]: '' });
    expect(vault.get('one')).toBe('sk-new');
    expect(store.get(SETTINGS)).not.toContain('sk-new');
  });

  // Breaks: a key store that does not answer at all is taken for one that took the key.
  it('stays when main does not answer', async () => {
    (window as unknown as { electronAPI: { aiSecrets: { set: unknown } } }).electronAPI.aiSecrets.set = async () => { throw new Error('lost sk-one'); };
    setDefaultProvider('one');
    await settled();
    expect(keys()).toEqual({ one: 'sk-one', two: 'sk-two' });
    expect(saved()).toEqual({ one: false, two: false });
  });
});
