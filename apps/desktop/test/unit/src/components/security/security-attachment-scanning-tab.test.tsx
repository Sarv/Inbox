// @vitest-environment happy-dom
import type { AntivirusSetupStatus } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Security } from '../../../../../src/components/security/Security';
import type { AttachmentScannerSummary, ScannerConnectionTest } from '../../../../../src/utils/attachment-scan-failures';
import { cleanup, fire, render, settle, type Mounted } from '../../../../helpers/render';

/**
 * Security → Attachment scanning: the one place to check, test or redo the
 * scanner setup once a scanner extension is on.
 *
 * What breaks if this file goes red: the tab shows with no scanner on (or hides
 * with one on), the saved setup is misreported (address, approved accounts,
 * where the sign-in is kept), Test connection does not say OK or why not, Set
 * up does not open the setup dialog, or the last failed scan is not shown.
 */
const accounts = [{ id: 'work', name: 'Work', email: 'work@example.test' }, { id: 'personal', name: 'Personal', email: 'personal@example.test' }];
const configured: AntivirusSetupStatus = {
  endpoint: 'https://av.sarv.com', configured: true, enabled: true, credentialStorage: 'os-keychain',
  allowedAccountIds: ['work'], allowBody: false, accounts,
};
const scanner: AttachmentScannerSummary = { extensionId: 'clamav-scan', name: 'ClamAV Scan', available: true, granted: true, lastFailure: null };
const NOW = Date.parse('2026-12-03T12:00:00Z');

const api = {
  listScanners: vi.fn(),
  getSetup: vi.fn(),
  testConnection: vi.fn(),
  getUnscannedWarningPreferences: vi.fn(async () => ({ success: true, data: { suppressedAccountIds: [] as string[] } })),
  resetUnscannedWarningPreference: vi.fn(),
  probe: vi.fn(), configure: vi.fn(), disable: vi.fn(),
  connectSarvOAuth: vi.fn(), completeSarvOAuth: vi.fn(), cancelSarvOAuth: vi.fn(async () => ({ success: true })),
  onOpenSetup: () => () => {},
};

let mounted: Mounted;
const mount = async (initialTab?: 'overview' | 'scanning', antivirus: unknown = api) => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    security: { getHeaderBackfillState: async () => ({ success: false }), onHeaderBackfillProgress: () => () => {} },
    spam: { getReputationState: async () => ({ success: false }), onReputationProgress: () => () => {} },
    antivirus, app: { openExternal: vi.fn() },
  };
  mounted = render(<Security initialTab={initialTab} />);
  await settle(); await settle();
};
const tabLabels = () => mounted.all('nav[aria-label="Security sections"] button').map((button) => button.textContent);
const button = (text: string) => mounted.all('button').find((element) => element.textContent === text) as HTMLButtonElement | undefined;
const card = () => mounted.find('[data-scanner="clamav-scan"]');
const row = (term: string) => [...(card()?.querySelectorAll('dl > div') ?? [])].find((div) => div.querySelector('dt')?.textContent === term)?.querySelector('dd')?.textContent;

beforeEach(() => {
  api.listScanners.mockReset().mockResolvedValue({ success: true, data: [scanner] });
  api.getSetup.mockReset().mockResolvedValue({ success: true, data: configured });
  api.testConnection.mockReset();
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('when the tab is shown', () => {
  it('hides the tab while no scanner extension is on', async () => {
    api.listScanners.mockResolvedValue({ success: true, data: [] });
    await mount();
    expect(tabLabels()).not.toContain('Attachment scanning');
    expect(tabLabels()).toContain('Spam');
  });

  it('hides the tab when this build cannot list scanners, or the answer failed', async () => {
    await mount(undefined, {});
    expect(tabLabels()).not.toContain('Attachment scanning');
    cleanup();
    api.listScanners.mockResolvedValue({ success: false, error: 'Scanner setup must be opened from Sarv Inbox.' });
    await mount();
    expect(tabLabels()).not.toContain('Attachment scanning');
  });

  it('shows the tab while a scanner extension is on, and opens it', async () => {
    await mount();
    expect(tabLabels()).toContain('Attachment scanning');
    fire(button('Attachment scanning')!, 'click'); await settle();
    expect(card()).not.toBeNull();
    expect(api.getSetup).toHaveBeenCalledWith('clamav-scan');
  });

  // Breaks: asked for by name while no scanner is on, the page shows an empty section.
  it('falls back to the overview when the tab was asked for but no scanner is on', async () => {
    api.listScanners.mockResolvedValue({ success: true, data: [] });
    await mount('scanning');
    expect(card()).toBeNull();
    expect(mounted.container.textContent).toContain('Security levels');
  });
});

describe('the saved setup', () => {
  it('shows status, address, approved account names and where the sign-in is kept, never a credential', async () => {
    await mount('scanning');
    expect(row('Status')).toBe('Set up');
    expect(row('Scanner address')).toBe('https://av.sarv.com');
    expect(row('Accounts it may scan')).toBe('Work');
    expect(row('Sign-in kept')).toBe('In the system keychain');
    expect(button('Sign in again or change setup')).toBeDefined();
    expect(card()?.textContent).toContain('No failed scans since Inbox started.');
  });

  it.each([
    [{ credentialStorage: 'session' as const }, 'Set up', 'In memory for this session only. Sign in again after quitting Inbox.'],
    [{ savedCredentialsLocked: true, enabled: false }, 'Saved sign-in is locked', 'In the system keychain, which is locked. Unlock it, or sign in again for this session.'],
    [{ signInRejected: true }, 'The scanner refused the saved sign-in', 'In the system keychain'],
    [{ credentialStorage: undefined }, 'Set up', 'Unknown'],
  ])('reports %j', async (change, status, kept) => {
    api.getSetup.mockResolvedValue({ success: true, data: { ...configured, ...change } });
    await mount('scanning');
    expect(row('Status')).toBe(status);
    expect(row('Sign-in kept')).toBe(kept);
  });

  it('offers setup, and no test, before anything is saved', async () => {
    api.getSetup.mockResolvedValue({ success: true, data: { ...configured, endpoint: '', configured: false, enabled: false, allowedAccountIds: [], credentialStorage: undefined } });
    await mount('scanning');
    expect(row('Status')).toBe('Not set up');
    expect(row('Scanner address')).toBe('None');
    expect(row('Accounts it may scan')).toBe('None approved yet');
    expect(row('Sign-in kept')).toBe('Nothing saved');
    expect(button('Test connection')?.disabled).toBe(true);
    expect(button('Set up scanning')).toBeDefined();
  });

  it('says why a scanner that is on cannot be used, without asking for its setup', async () => {
    api.listScanners.mockResolvedValue({ success: true, data: [{ ...scanner, granted: false }] });
    await mount('scanning');
    expect(card()?.textContent).toContain('does not have permission to scan attachments');
    api.listScanners.mockResolvedValue({ success: true, data: [{ ...scanner, available: false }] });
    cleanup(); await mount('scanning');
    expect(card()?.textContent).toContain('could not be loaded');
    expect(api.getSetup).not.toHaveBeenCalled();
  });

  it('says when the setup could not be read', async () => {
    api.getSetup.mockResolvedValue({ success: false, error: 'private detail' });
    await mount('scanning');
    expect(card()?.textContent).toContain('Scanner setup could not be read. Try again.');
    expect(card()?.textContent).not.toContain('private detail');
  });
});

describe('Test connection', () => {
  it('says the scanner answered, with its engine and how old its definitions are', async () => {
    const result: ScannerConnectionTest = { ok: true, checkedAt: NOW,
      engine: { name: 'ClamAV', version: '1.5.4', signatureVersion: '27841', signaturesUpdatedAt: new Date(NOW - 3 * 3600_000).toISOString() } };
    api.testConnection.mockResolvedValue({ success: true, data: result });
    await mount('scanning');
    fire(button('Test connection')!, 'click'); await settle();
    expect(api.testConnection).toHaveBeenCalledExactlyOnceWith('clamav-scan');
    expect(mounted.find('[data-test-result="ok"]')?.textContent).toBe('Connected. ClamAV 1.5.4, virus definitions 27841 updated 3 hours ago.');
  });

  it('says why not, whether it can clear on its own, and rereads the setup', async () => {
    api.testConnection.mockResolvedValue({ success: true, data: { ok: false, checkedAt: NOW, reason: 'sign-in-rejected', transient: false } });
    await mount('scanning');
    api.getSetup.mockResolvedValue({ success: true, data: { ...configured, signInRejected: true } });
    fire(button('Test connection')!, 'click'); await settle(); await settle();
    const text = mounted.find('[data-test-result="failed"]')?.textContent;
    expect(text).toContain('The scanner did not accept the saved sign-in. Sign in again.');
    expect(text).toContain('This needs your attention');
    expect(row('Status')).toBe('The scanner refused the saved sign-in');
    api.testConnection.mockResolvedValue({ success: true, data: { ok: false, checkedAt: NOW, reason: 'unreachable', transient: true } });
    fire(button('Test connection')!, 'click'); await settle();
    expect(mounted.find('[data-test-result="failed"]')?.textContent).toContain('This usually clears on its own');
  });

  it('says when the test itself could not run', async () => {
    api.testConnection.mockRejectedValue(new Error('IPC gone'));
    await mount('scanning');
    fire(button('Test connection')!, 'click'); await settle();
    expect(card()?.textContent).toContain('The connection test could not run. Try again.');
    expect(button('Test connection')?.disabled).toBe(false);
  });
});

describe('Set up and the last failure', () => {
  it('opens the one setup dialog for this scanner and rereads everything when it closes', async () => {
    await mount('scanning');
    fire(button('Sign in again or change setup')!, 'click'); await settle();
    expect(mounted.find('#antivirus-setup-title')?.textContent).toBe('Set up antivirus scanning');
    expect(mounted.find('[role="dialog"]')?.textContent).toContain('Scanner access for clamav-scan');
    const listed = api.listScanners.mock.calls.length; const read = api.getSetup.mock.calls.length;
    fire(mounted.byLabel('Close scanner setup'), 'click'); await settle();
    expect(mounted.find('#antivirus-setup-title')).toBeNull();
    expect(api.listScanners.mock.calls.length).toBeGreaterThan(listed);
    expect(api.getSetup.mock.calls.length).toBeGreaterThan(read);
  });

  it('shows the last failed scan in words, with its time and whether it can clear on its own', async () => {
    const at = Date.parse('2026-12-03T10:15:00Z');
    api.listScanners.mockResolvedValue({ success: true, data: [{ ...scanner, lastFailure: { reason: 'sign-in-rejected', transient: false, at } }] });
    await mount('scanning');
    const failure = mounted.find('[data-last-failure]');
    expect(failure?.getAttribute('data-last-failure')).toBe('sign-in-rejected');
    expect(failure?.textContent).toContain(`Last failed scan, ${new Date(at).toLocaleString()}:`);
    expect(failure?.textContent).toContain('The scanner did not accept the saved sign-in.');
    expect(failure?.textContent).toContain('This needs your attention');
  });
});
