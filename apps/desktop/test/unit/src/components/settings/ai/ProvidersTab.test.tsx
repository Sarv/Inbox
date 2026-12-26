// @vitest-environment happy-dom
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProvidersTab } from '../../../../../../src/components/settings/ai/ProvidersTab';
import { DEFAULT_AGENT_SETTINGS, isAIAssistEnabled, loadAgentSettings, saveAgentSettings } from '../../../../../../src/services/agent-settings';
import { setAiConsent } from '../../../../../../src/services/ai-consent';
import { addValidatedProvider, endUncheckedSarvSignIn, loadAISettings, removeProvider, removeProviderAndEndSignIn, setDefaultProvider, syncAIProviderToMain, testProvider, type AIProvider } from '../../../../../../src/services/ai-service';
import { checkAIConnection, loadSarvAIConnection } from '../../../../../../src/services/onboarding-ai-connection';
import type { SecureStorageStatus } from '../../../../../../src/types/secure-storage';
import { act, cleanup, fire, render, settle, toggle, typeInto, type Mounted } from '../../../../../helpers/render';

// Changed deliberately (CASA I-7): the setup flow now builds the non-Sarv
// disclosure with ai-consent's providerAIDisclosure, so the real one is kept;
// only the consent write and the Sarv text are still stubbed.
vi.mock('../../../../../../src/services/ai-consent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../../src/services/ai-consent')>()),
  setAiConsent: vi.fn(), SARV_AI_DISCLOSURE: 'Sarv processes your email.',
}));
vi.mock('../../../../../../src/services/ai-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../../src/services/ai-service')>();
  return { ...actual, loadAISettings: vi.fn(), addValidatedProvider: vi.fn(), removeProvider: vi.fn(), removeProviderAndEndSignIn: vi.fn(), endUncheckedSarvSignIn: vi.fn(), setDefaultProvider: vi.fn(), syncAIProviderToMain: vi.fn(), testProvider: vi.fn() };
});
vi.mock('../../../../../../src/services/onboarding-ai-connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../../src/services/onboarding-ai-connection')>();
  return { ...actual, checkAIConnection: vi.fn(), loadSarvAIConnection: vi.fn() };
});

// Removing asks first (it used to remove at once): the answer of the shared dialog.
const { requestConfirm } = vi.hoisted(() => ({ requestConfirm: vi.fn() }));
vi.mock('../../../../../../src/store/confirm-service', () => ({ requestConfirm }));

const button = (view: Mounted, label: string) => view.all('button').find((element) => element.textContent?.includes(label)) || null;
let stored: AIProvider[];
const storageStatus = vi.fn();
const protectedStorage: SecureStorageStatus = {
  platform: 'darwin', keyStore: 'available', databaseKey: 'encrypted', databaseKeyProtection: 'encrypted', databaseReadable: true,
  stores: [{ id: 'ai-keys', label: 'AI API keys', envelope: 'plaintext', protectedByDatabase: true, protection: 'encrypted' }],
};
// A saved provider as the renderer sees it: the key stays in main (hasStoredKey).
const existing = (): AIProvider => ({ id: 'existing', name: 'Existing OpenAI', type: 'openai', apiKey: '', hasStoredKey: true, model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', isDefault: true });
function Harness() {
  const [providers, setProviders] = useState(stored);
  return <ProvidersTab aiProviders={providers} setAiProviders={setProviders} />;
}
async function configure(view: Mounted) {
  fire(button(view, 'Add provider'), 'click');
  fire(button(view, 'OpenAI'), 'click');
  typeInto(view.find('input[type="password"]'), 'new-key');
  fire(button(view, 'Check connection'), 'click'); await settle();
  const model = view.byLabel('Model') as HTMLSelectElement; model.value = 'available-model'; fire(model, 'change');
  toggle(view.find('input[type="checkbox"]'));
}
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear(); stored = [];
  requestConfirm.mockReset().mockResolvedValue(true);
  vi.mocked(loadAISettings).mockImplementation(() => ({ providers: stored }));
  vi.mocked(checkAIConnection).mockImplementation(async (connection) => ({ ...connection, verified: true, models: [{ id: 'available-model', name: 'Available model' }], model: 'available-model' }));
  vi.mocked(testProvider).mockResolvedValue({ success: true, message: 'Connection works' });
  vi.mocked(addValidatedProvider).mockImplementation(async (draft, _isCurrent, options) => {
    const provider: AIProvider = { ...draft, id: options?.existingId || 'new-provider', isDefault: options?.existingId ? stored.find((entry) => entry.id === options.existingId)!.isDefault : !stored.length };
    stored = options?.existingId ? stored.map((entry) => entry.id === options.existingId ? provider : entry) : [...stored, provider];
    return provider;
  });
  vi.mocked(removeProvider).mockImplementation((id) => { stored = stored.filter((provider) => provider.id !== id); if (stored.length && !stored.some((provider) => provider.isDefault)) stored[0].isDefault = true; });
  // The Remove button removes through removeProviderAndEndSignIn (it also ends a
  // Sarv sign-in, CASA 2.2.1); here it removes as removeProvider does and ends nothing.
  vi.mocked(removeProviderAndEndSignIn).mockImplementation(async (id) => { removeProvider(id); return null; });
  vi.mocked(setDefaultProvider).mockImplementation((id) => { stored = stored.map((provider) => ({ ...provider, isDefault: provider.id === id })); });
  storageStatus.mockReset().mockResolvedValue({ success: true, data: protectedStorage });
  window.electronAPI = { oauth: { cancel: vi.fn(async () => ({ success: true })) }, secureCreds: { status: storageStatus } } as unknown as typeof window.electronAPI;
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; vi.useRealTimers(); });

describe('AI Providers settings onboarding flow', () => {
  // Merely visiting provider settings must not add Sarv entries, disable AI, or alter onboarding progress.
  it('has no configuration side effects on opening and reuses the actual provider icons', () => {
    stored = [existing()]; localStorage.setItem('sentinel-onboarding', 'complete');
    const view = render(<Harness />);
    expect(loadSarvAIConnection).not.toHaveBeenCalled(); expect(syncAIProviderToMain).not.toHaveBeenCalled(); expect(setAiConsent).not.toHaveBeenCalled();
    expect(view.find('img')?.getAttribute('src')).toContain('openai');
    expect(localStorage.getItem('sentinel-onboarding')).toBe('complete');
    expect(view.byLabel('Edit Existing OpenAI')).not.toBeNull(); expect(view.byLabel('Remove Existing OpenAI')).not.toBeNull();
  });

  // Clicking a provider immediately advances, and cancelling returns focus while preserving the working provider.
  it('opens the centered provider flow with blank credentials and cancels without changing settings', () => {
    stored = [existing()]; const view = render(<Harness />);
    const opener = button(view, 'Add provider')!; opener.focus(); fire(opener, 'click');
    expect(view.find('[role="dialog"]')).not.toBeNull();
    expect(view.container.textContent).toContain('Choose your AI provider');
    fire(button(view, 'Google Gemini'), 'click');
    expect(view.container.textContent).toContain('Connect Google Gemini');
    expect(view.find('input[type="password"]')).toHaveProperty('value', '');
    fire(button(view, 'Cancel'), 'click');
    expect(view.find('[role="dialog"]')).toBeNull(); expect(document.activeElement).toBe(opener);
    expect(stored).toEqual([existing()]); expect(setAiConsent).not.toHaveBeenCalled(); expect(syncAIProviderToMain).not.toHaveBeenCalled();
  });

  // Successful settings addition must update the list/main config without overwriting an existing default.
  it('adds a validated provider, preserves the default and starts another addition blank', async () => {
    stored = [existing()]; const view = render(<Harness />); await configure(view);
    fire(button(view, 'Test model and save provider'), 'click'); await settle();
    expect(view.find('[role="dialog"]')).toBeNull(); expect(stored).toHaveLength(2); expect(stored[0].isDefault).toBe(true); expect(stored[1].isDefault).toBe(false);
    expect(syncAIProviderToMain).toHaveBeenCalledOnce();
    fire(button(view, 'Add provider'), 'click'); fire(button(view, 'OpenAI'), 'click');
    expect(view.find('input[type="password"]')).toHaveProperty('value', '');
  });

  // Explicit edit validates the selected entry and retains its identity/default instead of creating a second row.
  it('edits a saved provider using the same connection/model flow', async () => {
    stored = [existing()]; const view = render(<Harness />);
    fire(view.byLabel('Edit Existing OpenAI'), 'click');
    // Changed deliberately (CASA H-1): the saved key is never put back into the
    // form — the field starts blank and says a key is saved.
    expect(view.container.textContent).toContain('Edit Existing OpenAI'); expect(view.find('input[type="password"]')).toHaveProperty('value', '');
    expect(view.find('input[type="password"]')).toHaveProperty('placeholder', 'Saved — leave blank to keep it');
    typeInto(view.find('input[type="password"]'), 'replacement-key'); fire(button(view, 'Check connection'), 'click'); await settle();
    toggle(view.find('input[type="checkbox"]')); fire(button(view, 'Test model and save provider'), 'click'); await settle();
    expect(stored).toHaveLength(1); expect(stored[0]).toMatchObject({ id: 'existing', apiKey: 'replacement-key', model: 'available-model', isDefault: true });
  });

  // A failed model leaves the draft visible and keeps the existing provider usable.
  it('retains failed drafts without saving and ignores an interrupted connection result', async () => {
    stored = [existing()]; vi.mocked(testProvider).mockResolvedValueOnce({ success: false, message: 'Model unavailable' });
    const view = render(<Harness />); await configure(view); fire(button(view, 'Test model and save provider'), 'click'); await settle();
    expect(view.find('[role="alert"]')?.textContent).toContain('Model unavailable'); expect(addValidatedProvider).not.toHaveBeenCalled();
    fire(view.byLabel('Close setup'), 'click');
    let resolve!: (value: Awaited<ReturnType<typeof checkAIConnection>>) => void;
    vi.mocked(checkAIConnection).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    fire(button(view, 'Add provider'), 'click'); fire(button(view, 'OpenAI'), 'click'); typeInto(view.find('input[type="password"]'), 'another-key'); fire(button(view, 'Check connection'), 'click');
    fire(view.find('[role="dialog"]'), 'keydown', { key: 'Escape' });
    resolve({ type: 'openai', name: 'OpenAI', apiKey: 'another-key', baseUrl: 'https://api.openai.com/v1', authMethod: 'apiKey', useApiKey: true, verified: true, models: [], model: '', manualModel: false }); await settle();
    expect(view.find('[role="dialog"]')).toBeNull(); expect(stored).toEqual([existing()]); expect(setAiConsent).not.toHaveBeenCalled();
  });

  // Default/remove operations must retain the existing management functionality and resync the chosen provider.
  it('changes default and removes providers while promoting the remaining connection', async () => {
    stored = [existing(), { ...existing(), id: 'second', name: 'Other AI', type: 'custom', apiKey: '', model: 'local-model', isDefault: false }];
    const view = render(<Harness />); fire(button(view, 'Make default'), 'click');
    expect(setDefaultProvider).toHaveBeenCalledWith('second'); expect(stored[1].isDefault).toBe(true);
    fire(view.byLabel('Remove Other AI'), 'click'); await settle(); expect(stored).toHaveLength(1); expect(stored[0].isDefault).toBe(true);
    fire(view.byLabel('Remove Existing OpenAI'), 'click'); await settle(); expect(view.container.textContent).toContain('No AI providers connected'); expect(syncAIProviderToMain).toHaveBeenCalledTimes(3);
  });

  // Breaks: one click on the bin deletes the saved key and stops all AI, with no question.
  it('asks before it removes a provider, and says what that costs', async () => {
    stored = [existing(), { ...existing(), id: 'second', name: 'Other AI', isDefault: false }];
    requestConfirm.mockResolvedValue(false);
    const view = render(<Harness />);
    fire(view.byLabel('Remove Existing OpenAI'), 'click'); await settle();
    fire(view.byLabel('Remove Other AI'), 'click'); await settle();
    expect(removeProviderAndEndSignIn).not.toHaveBeenCalled();
    expect(stored).toHaveLength(2);
    expect(requestConfirm.mock.calls.map(([options]) => options.message)).toEqual([
      'Its settings and saved key are deleted. AI goes on with your other provider.',
      'Its settings and saved key are deleted.',
    ]);
    cleanup();
    stored = [{ ...existing(), name: 'Sarv AI', authMethod: 'oauth' }];
    fire(render(<Harness />).byLabel('Remove Sarv AI'), 'click'); await settle();
    expect(requestConfirm.mock.lastCall![0]).toMatchObject({ title: 'Remove Sarv AI?', message: expect.stringMatching(/sign-in is no longer used.*AI stops/) });
  });

  // Breaks: a strip at the top of the window stays uncovered behind the setup dialog,
  // whose overlay took the spacing of the box it was in.
  it('opens the setup dialog outside the spaced box', () => {
    const view = render(<Harness />);
    fire(button(view, 'Add provider'), 'click');
    expect(view.find('[role="dialog"]')!.closest('.space-y-6')).toBeNull();
  });

  // CASA 2.2.1: removing the last AI provider on a Sarv sign-in also ends the
  // sign-in. Breaks: the provider waits in the list for Sarv's answer, or the
  // user is not told when Sarv could not confirm (as removing a Sarv mailbox tells them).
  describe('removing the last provider on a Sarv sign-in', () => {
    const sarv = (): AIProvider => ({ id: 'sarv-ai', name: 'Sarv AI', type: 'sarv', apiKey: '', model: 'sarv-model', isDefault: true, authMethod: 'oauth', oauthProvider: 'sarv', oauthEmail: 'ai@sarv.com' });

    it('leaves the list at once and says so when Sarv could not confirm the sign-in ended', async () => {
      stored = [sarv()];
      let finish!: (value: Awaited<ReturnType<typeof removeProviderAndEndSignIn>>) => void;
      vi.mocked(removeProviderAndEndSignIn).mockImplementationOnce((id) => { removeProvider(id); return new Promise((done) => { finish = done; }); });
      const view = render(<Harness />);
      fire(view.byLabel('Remove Sarv AI'), 'click'); await settle();
      expect(removeProviderAndEndSignIn).toHaveBeenCalledExactlyOnceWith('sarv-ai');
      expect(view.container.textContent).toContain('No AI providers connected');
      expect(syncAIProviderToMain).toHaveBeenCalledOnce();
      expect(view.find('[role="status"]')).toBeNull();

      finish({ email: 'ai@sarv.com', revocation: 'failed' }); await settle();
      const notice = view.find('[role="status"]');
      expect(notice?.textContent).toContain('Sarv AI for ai@sarv.com was removed and its sign-in deleted from this device');
      expect(notice?.textContent).toContain("couldn't confirm that Sarv ended it");
      fire(view.byLabel('Dismiss'), 'click');
      expect(view.find('[role="status"]')).toBeNull();
    });

    it.each(['revoked', 'skipped', 'unsupported'] as const)('says nothing more when the sign-in outcome is %s', async (revocation) => {
      stored = [sarv()];
      vi.mocked(removeProviderAndEndSignIn).mockImplementationOnce(async (id) => { removeProvider(id); return { email: 'ai@sarv.com', revocation }; });
      const view = render(<Harness />);
      fire(view.byLabel('Remove Sarv AI'), 'click'); await settle();
      expect(view.container.textContent).toContain('No AI providers connected');
      expect(view.find('[role="status"]')).toBeNull();
    });

    // R4 review, finding 3. Main could not read the account list, so it ended
    // nothing ('unchecked'). Breaks: the provider is gone, the Sarv sign-in's
    // tokens and grant stay live, nothing says so, and Settings has no entry
    // left to end it (CASA 2.2.1).
    describe('when main could not check whether a mailbox still uses the sign-in', () => {
      const removeUnchecked = async () => {
        stored = [sarv()];
        vi.mocked(removeProviderAndEndSignIn).mockImplementationOnce(async (id) => { removeProvider(id); return { email: 'ai@sarv.com', revocation: 'unchecked' }; });
        const view = render(<Harness />);
        fire(view.byLabel('Remove Sarv AI'), 'click'); await settle();
        return view;
      };

      it('says the sign-in is still active and offers to end it', async () => {
        const view = await removeUnchecked();
        const notice = view.find('[role="status"]');
        expect(notice?.textContent).toContain('Sarv AI for ai@sarv.com was removed, but Sarv Inbox could not check');
        expect(notice?.textContent).toContain('still active on this device');
        expect(button(view, 'End sign-in')).not.toBeNull();
      });

      // Transient, then success.
      it('ends it on "End sign-in" and then says nothing more', async () => {
        vi.mocked(endUncheckedSarvSignIn).mockResolvedValueOnce('revoked');
        const view = await removeUnchecked();
        fire(button(view, 'End sign-in'), 'click'); await settle();
        expect(endUncheckedSarvSignIn).toHaveBeenCalledExactlyOnceWith('ai@sarv.com');
        expect(view.find('[role="status"]')).toBeNull();
      });

      // Still unreadable: the notice stays, and can be tried again (re-run).
      it('keeps the notice while the list still cannot be read', async () => {
        vi.mocked(endUncheckedSarvSignIn).mockResolvedValueOnce('unchecked').mockResolvedValueOnce('revoked');
        const view = await removeUnchecked();
        fire(button(view, 'End sign-in'), 'click'); await settle();
        expect(view.find('[role="status"]')?.textContent).toContain('still active on this device');
        fire(button(view, 'End sign-in'), 'click'); await settle();
        expect(endUncheckedSarvSignIn).toHaveBeenCalledTimes(2);
        expect(view.find('[role="status"]')).toBeNull();
      });

      // Ended here, but Sarv did not confirm: the existing notice takes over.
      it('hands over to the "could not confirm" notice when Sarv does not answer', async () => {
        vi.mocked(endUncheckedSarvSignIn).mockResolvedValueOnce('failed');
        const view = await removeUnchecked();
        fire(button(view, 'End sign-in'), 'click'); await settle();
        const notices = view.all('[role="status"]');
        expect(notices).toHaveLength(1);
        expect(notices[0].textContent).toContain("couldn't confirm that Sarv ended it");
      });

      it('can be dismissed', async () => {
        const view = await removeUnchecked();
        fire(view.byLabel('Dismiss'), 'click');
        expect(view.find('[role="status"]')).toBeNull();
        expect(endUncheckedSarvSignIn).not.toHaveBeenCalled();
      });
    });
  });

  // The saved metadata, rather than the save envelope flag alone, establishes
  // whether data is unprotected. A plaintext inner envelope may have DB protection.
  it('reports metadata-confirmed unprotected AI key data after a successful save', async () => {
    vi.mocked(addValidatedProvider).mockImplementationOnce(async (draft) => { const provider = { ...draft, id: 'new-provider', isDefault: true }; stored = [provider]; return { ...provider, keyStorageEncrypted: false }; });
    storageStatus.mockResolvedValue({ success: true, data: { ...protectedStorage, stores: [{ ...protectedStorage.stores[0]!, protectedByDatabase: false, protection: 'unprotected' }] } });
    const view = render(<Harness />); await configure(view); fire(button(view, 'Test model and save provider'), 'click'); await settle();
    expect(view.find('[role="status"]')?.textContent).toContain('Some saved AI key data is not protected at rest.');
    expect(view.container.textContent).not.toContain('no available system keyring');
  });

  it('does not call a plaintext inner AI key envelope exposed when its database protects it', async () => {
    vi.mocked(addValidatedProvider).mockImplementationOnce(async (draft) => { const provider = { ...draft, id: 'new-provider', isDefault: true }; stored = [provider]; return { ...provider, keyStorageEncrypted: false }; });
    const view = render(<Harness />); await configure(view); fire(button(view, 'Test model and save provider'), 'click'); await settle();
    expect(storageStatus).toHaveBeenCalledOnce();
    expect(view.find('[role="status"]')).toBeNull();
    expect(view.container.textContent).not.toMatch(/not protected at rest|saved without encryption/);
  });

  it('keeps the saved key warning visible when protection could not be verified', async () => {
    vi.mocked(addValidatedProvider).mockImplementationOnce(async (draft) => { const provider = { ...draft, id: 'new-provider', isDefault: true }; stored = [provider]; return { ...provider, keyStorageEncrypted: false }; });
    storageStatus.mockResolvedValue({ success: false, error: 'Synthetic metadata failure' });
    const view = render(<Harness />); await configure(view); fire(button(view, 'Test model and save provider'), 'click'); await settle();
    expect(view.find('[role="status"]')?.textContent).toContain('at-rest protection could not be verified');
    expect(view.find('[role="status"]')?.textContent).not.toContain('not protected at rest');
  });

  // Older concurrent test results cannot replace the latest provider status. Changed on purpose
  // (LT-097): the result went away after five seconds, before it was read; it stays until the next action.
  it('tests providers, ignores stale results and keeps the latest result until the next action', async () => {
    vi.useFakeTimers(); stored = [existing(), { ...existing(), id: 'second', name: 'Second', model: 'custom-model', isDefault: false, authMethod: 'oauth', oauthEmail: 'sarv@example.com', baseUrl: undefined }];
    let firstResolve!: (value: Awaited<ReturnType<typeof testProvider>>) => void;
    vi.mocked(testProvider).mockReturnValueOnce(new Promise((done) => { firstResolve = done; })).mockResolvedValueOnce({ success: false, message: 'Second failed' });
    const view = render(<Harness />); fire(view.byLabel('Test Existing OpenAI'), 'click'); fire(view.byLabel('Test Second'), 'click'); await settle();
    firstResolve({ success: true, message: 'Old result' }); await settle(); expect(view.container.textContent).toContain('Second failed'); expect(view.container.textContent).not.toContain('Old result');
    await vi.advanceTimersByTimeAsync(10 * 60_000); await settle(); expect(view.container.textContent).toContain('Second failed');
    vi.mocked(testProvider).mockResolvedValueOnce({ success: true, message: 'Healthy' }); fire(view.byLabel('Test Existing OpenAI'), 'click'); await settle(); expect(view.container.textContent).toContain('Healthy');
    expect(view.container.textContent).not.toContain('Second failed');
    fire(view.byLabel('Edit Second'), 'click'); fire(view.byLabel('Close setup'), 'click');
    expect(view.container.textContent).not.toContain('Healthy');
  });

  describe('a provider that does not answer the test', () => {
    /** Answers only when the test is given up, as the real request does. */
    const silent = () => {
      const signals: AbortSignal[] = [];
      vi.mocked(testProvider).mockImplementation((_provider, options) => new Promise((done) => {
        signals.push(options!.signal!);
        options!.signal!.addEventListener('abort', () => done({ success: false, message: 'cancelled' }));
      }));
      return signals;
    };

    // Breaks: the button spins for minutes and then says nothing the user can act on (LT-097).
    it('is given up after a minute, in words that say so', async () => {
      vi.useFakeTimers(); stored = [existing()]; const signals = silent();
      const view = render(<Harness />); fire(view.byLabel('Test Existing OpenAI'), 'click');
      expect(view.byLabel('Test Existing OpenAI')!.textContent).toBe('Testing…');
      await act(async () => { await vi.advanceTimersByTimeAsync(59_000); });
      expect(signals[0].aborted).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(signals[0].aborted).toBe(true);
      expect(view.find('[role="status"]')!.textContent).toBe('The AI provider did not answer in time. Try again.');
      expect((view.byLabel('Test Existing OpenAI') as HTMLButtonElement).disabled).toBe(false);
    });

    // Breaks: a test that hangs cannot be stopped, or a stopped one reports a failure nobody asked about.
    it('can be cancelled, and says nothing then', async () => {
      stored = [existing()]; const signals = silent();
      const view = render(<Harness />); fire(view.byLabel('Test Existing OpenAI'), 'click');
      fire(view.byLabel('Cancel the test of Existing OpenAI'), 'click'); await settle();
      expect(signals[0].aborted).toBe(true);
      expect(view.find('[role="status"]')).toBeNull();
      expect(view.byLabel('Cancel the test of Existing OpenAI')).toBeNull();
      expect(view.byLabel('Test Existing OpenAI')!.textContent).toBe('Test');
    });

    // Breaks: leaving the page leaves the request running for up to a minute.
    it('ends with the page', async () => {
      stored = [existing()]; const signals = silent();
      const view = render(<Harness />); fire(view.byLabel('Test Existing OpenAI'), 'click');
      view.unmount(); await settle();
      expect(signals[0].aborted).toBe(true);
    });
  });
});

describe('AI Assist beside the providers (LT-139)', () => {
  const setConfig = vi.fn(async () => ({ success: true }));
  const order: string[] = [];
  beforeEach(() => {
    order.length = 0;
    setConfig.mockClear().mockImplementation(async () => { order.push('switch'); return { success: true }; });
    vi.mocked(syncAIProviderToMain).mockImplementation(async () => { await Promise.resolve(); order.push('provider'); });
    window.electronAPI = { ...window.electronAPI, agent: { setConfig } } as unknown as typeof window.electronAPI;
  });
  const off = (over = {}) => saveAgentSettings({ ...DEFAULT_AGENT_SETTINGS, enabled: false, draftReplies: false, ...over });
  const line = (view: Mounted) => view.find('[data-testid="ai-assist-off"]');

  // Breaks: "Allow AI to process my email" is ticked and tested, and nothing is ever sorted;
  // or main gets the switch before the provider and closes the waiting mail as failed.
  it('goes on when a provider is connected with the box ticked, after the provider reached main', async () => {
    off(); const view = render(<Harness />); await configure(view);
    fire(button(view, 'Test model and save provider'), 'click'); await settle();
    expect(isAIAssistEnabled()).toBe(true);
    // Every other answer of the user stays as it was.
    expect(loadAgentSettings().draftReplies).toBe(false);
    expect(order).toEqual(['provider', 'switch']);
    expect(setConfig).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, draftReplies: false }));
    expect(line(view)).toBeNull();
  });

  // Breaks: the setup was cancelled, or the model test failed, and sorting starts anyway.
  it('stays off when nothing was connected', async () => {
    off(); vi.mocked(testProvider).mockResolvedValueOnce({ success: false, message: 'Model unavailable' });
    const view = render(<Harness />); await configure(view);
    fire(button(view, 'Test model and save provider'), 'click'); await settle();
    fire(button(view, 'Cancel'), 'click'); await settle();
    expect(isAIAssistEnabled()).toBe(false);
    expect(setConfig).not.toHaveBeenCalled();
  });

  // Breaks: a new key for a provider switches on the sorting the user had switched off.
  it('is left alone by an edit, and the page says that it is off, with a button', async () => {
    off(); stored = [existing()]; const view = render(<Harness />);
    expect(line(view)!.textContent).toContain('AI Assist is off: new mail is not sorted, and no replies are drafted.');
    fire(view.byLabel('Edit Existing OpenAI'), 'click'); typeInto(view.find('input[type="password"]'), 'replacement-key');
    fire(button(view, 'Check connection'), 'click'); await settle();
    toggle(view.find('input[type="checkbox"]')); fire(button(view, 'Test model and save provider'), 'click'); await settle();
    expect(isAIAssistEnabled()).toBe(false);
    fire(button(view, 'Turn on AI Assist'), 'click'); await settle();
    expect(isAIAssistEnabled()).toBe(true);
    expect(setConfig).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
    expect(line(view)).toBeNull();
  });

  // Breaks: a page without a provider talks about a switch that could not do anything.
  it('is not mentioned while it is on, or without a provider', () => {
    off(); expect(line(render(<Harness />))).toBeNull(); cleanup();
    stored = [existing()]; saveAgentSettings({ ...DEFAULT_AGENT_SETTINGS, enabled: true });
    expect(line(render(<Harness />))).toBeNull();
  });
});
