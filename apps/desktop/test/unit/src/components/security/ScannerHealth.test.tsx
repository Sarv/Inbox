// @vitest-environment happy-dom
import type { AntivirusSetupStatus } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AntivirusTab } from '../../../../../src/components/security/AntivirusTab';
import type { AttachmentScannerSummary, ScannerConnectionTest } from '../../../../../src/utils/attachment-scan-failures';
import { dateAndTime } from '../../../../../src/utils/clock';
import { cleanup, fire, render, settle, type Mounted } from '../../../../helpers/render';

/**
 * The health of the scanner inside Security → Antivirus (it was a tab of its
 * own, "Attachment scanning", until the two were joined).
 *
 * What breaks if this file goes red: the saved setup is misreported (address,
 * where the sign-in is kept), Test connection does not say OK or why not, the
 * last failed scan is not shown, or a refused or locked sign-in that blocks
 * attachments has no way to be renewed or turned off.
 */
const accounts = [{ id: 'work', name: 'Work', email: 'work@example.test' }, { id: 'personal', name: 'Personal', email: 'personal@example.test' }];
const configured: AntivirusSetupStatus = {
  endpoint: 'https://av.sarv.com', configured: true, enabled: true, credentialStorage: 'os-keychain',
  allowedAccountIds: ['personal'], allowBody: false, accounts,
};
const scanner: AttachmentScannerSummary = { extensionId: 'clamav-scan', name: 'ClamAV Scan', available: true, granted: true, lastFailure: null };
const NOW = Date.parse('2026-12-03T12:00:00Z');

const api = {
  listScanners: vi.fn(), getSetup: vi.fn(), testConnection: vi.fn(), probe: vi.fn(), disable: vi.fn(),
  getUnscannedWarningPreferences: vi.fn(async () => ({ success: true, data: { suppressedAccountIds: [] as string[] } })),
  connectSarvOAuth: vi.fn(), cancelSarvOAuth: vi.fn(async () => ({ success: true })),
};

let mounted: Mounted;
const mount = async (antivirus: unknown = api) => {
  (window as unknown as { electronAPI: unknown }).electronAPI = { antivirus, app: { openExternal: vi.fn() } };
  mounted = render(<AntivirusTab />);
  await settle(); await settle();
};
const button = (text: string) => mounted.all('button').find((element) => element.textContent === text) as HTMLButtonElement | undefined;
const health = () => mounted.find('[aria-label="Scanner connection"]');
const row = (term: string) => [...(health()?.querySelectorAll('dl > div') ?? [])].find((div) => div.querySelector('dt')?.textContent === term)?.querySelector('dd')?.textContent;
const text = () => mounted.container.textContent ?? '';

beforeEach(() => {
  api.listScanners.mockReset().mockResolvedValue({ success: true, data: [scanner] });
  api.getSetup.mockReset().mockResolvedValue({ success: true, data: configured });
  api.testConnection.mockReset(); api.probe.mockReset(); api.disable.mockReset();
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('the saved setup', () => {
  // Breaks: the user cannot tell which scanner gets their files, or is told a session-only sign-in is saved.
  it.each([
    [{}, 'In the system keychain'],
    [{ credentialStorage: 'session' as const }, 'In memory for this session only. Sign in again after quitting Inbox.'],
    [{ savedCredentialsLocked: true, enabled: false }, 'In the system keychain, which is locked. Unlock it, or sign in again for this session.'],
    [{ credentialStorage: undefined }, 'Unknown'],
  ])('shows the address and where the sign-in is kept for %j', async (change, kept) => {
    api.getSetup.mockResolvedValue({ success: true, data: { ...configured, ...change } });
    await mount();
    expect(row('Scanner address')).toBe('https://av.sarv.com');
    expect(row('Sign-in kept')).toBe(kept);
    expect(health()?.textContent).toContain('No failed scans since Inbox started.');
  });

  // Breaks: a tab for a scanner nobody set up offers a test and a way "off" that do nothing.
  it('shows no connection and nothing to turn off before anything is saved', async () => {
    api.getSetup.mockResolvedValue({ success: true, data: { ...configured, endpoint: '', configured: false, enabled: false, allowedAccountIds: [] } });
    await mount();
    expect(health()).toBeNull();
    expect(button('Turn off scanning')).toBeUndefined();
    expect(text()).toContain('Scanning is off.');
  });

  // Breaks: attachments stay blocked by an extension that cannot run, with no reason given.
  it('says why an extension that is on cannot scan', async () => {
    api.listScanners.mockResolvedValue({ success: true, data: [{ ...scanner, granted: false }] });
    await mount();
    expect(text()).toContain('does not have permission to scan attachments');
    api.listScanners.mockResolvedValue({ success: true, data: [{ ...scanner, available: false }] });
    cleanup(); await mount();
    expect(text()).toContain('could not be loaded');
  });

  // Breaks: an app that cannot list scanners loses the whole tab.
  it('still shows the setup when scanners cannot be listed', async () => {
    api.listScanners.mockRejectedValue(new Error('IPC gone'));
    await mount();
    expect(text()).toContain('Scanning is on');
    cleanup(); await mount({ ...api, listScanners: undefined });
    expect(text()).toContain('Scanning is on');
  });
});

describe('a sign-in the scanner refused', () => {
  // Breaks: once a 90-day sign-in expires every attachment is blocked, and the
  // tab still says "Scanning is on" with no way to sign in again.
  it('offers the Sarv sign-in again, for a mailbox that was approved, and a way to turn scanning off', async () => {
    api.getSetup.mockResolvedValue({ success: true, data: { ...configured, signInRejected: true } });
    api.connectSarvOAuth.mockResolvedValue({ success: false, error: 'Stopped.' });
    api.disable.mockResolvedValue({ success: true });
    await mount();
    expect(mounted.find('[aria-label="Refused scanner sign-in"]')?.textContent).toContain('stay blocked');
    expect(text()).not.toContain('Scanning is on');
    expect(text()).not.toContain('Scanning is off');
    fire(button('Sign in with Sarv')!, 'click'); await settle();
    expect(api.connectSarvOAuth).toHaveBeenCalledWith('personal');
    fire(button('Turn off scanning')!, 'click'); await settle();
    expect(api.disable).toHaveBeenCalledWith('clamav-scan');
  });

  // Breaks: a scanner set up by address before is offered a Sarv sign-in main
  // refuses, or its mailboxes are checked against Sarv's scanner instead.
  it('keeps another scanner\'s setup, and asks that scanner when its mailboxes change', async () => {
    api.getSetup.mockResolvedValue({ success: true, data: { ...configured, endpoint: 'https://scanner.example.test', signInRejected: true } });
    api.probe.mockResolvedValue({ success: false, error: 'No answer.' });
    await mount();
    expect(button('Sign in with Sarv')).toBeUndefined();
    expect(text()).toContain('scanned at https://scanner.example.test before');
    fire(button('Change approved mailboxes')!, 'click'); await settle();
    expect(api.probe).toHaveBeenCalledWith('clamav-scan', 'https://scanner.example.test');
  });
});

describe('Test connection', () => {
  // Breaks: a working scanner is not confirmed, or stale virus definitions go unnoticed.
  it('says the scanner answered, with its engine and how old its definitions are', async () => {
    const result: ScannerConnectionTest = { ok: true, checkedAt: NOW,
      engine: { name: 'ClamAV', version: '1.5.4', signatureVersion: '27841', signaturesUpdatedAt: new Date(NOW - 3 * 3600_000).toISOString() } };
    api.testConnection.mockResolvedValue({ success: true, data: result });
    await mount();
    fire(button('Test connection')!, 'click'); await settle();
    expect(api.testConnection).toHaveBeenCalledExactlyOnceWith('clamav-scan');
    expect(mounted.find('[data-test-result="ok"]')?.textContent).toBe('Connected. ClamAV 1.5.4, virus definitions 27841 updated 3 hours ago.');
  });

  // Breaks: a refused sign-in found by the test leaves the tab saying all is well.
  it('says why not, whether it can clear on its own, and rereads the setup', async () => {
    api.testConnection.mockResolvedValue({ success: true, data: { ok: false, checkedAt: NOW, reason: 'unreachable', transient: true } });
    await mount();
    fire(button('Test connection')!, 'click'); await settle();
    expect(mounted.find('[data-test-result="failed"]')?.textContent).toContain('This usually clears on its own');
    api.testConnection.mockResolvedValue({ success: true, data: { ok: false, checkedAt: NOW, reason: 'sign-in-rejected', transient: false } });
    api.getSetup.mockResolvedValue({ success: true, data: { ...configured, signInRejected: true } });
    fire(button('Test connection')!, 'click'); await settle(); await settle();
    expect(mounted.find('[data-test-result="failed"]')?.textContent).toContain('This needs your attention');
    expect(button('Sign in with Sarv')).toBeDefined();
  });

  // Breaks: a test that could not run looks like a scanner that answered, or the button stays stuck.
  it('says when the test itself could not run', async () => {
    api.testConnection.mockRejectedValue(new Error('IPC gone'));
    await mount();
    fire(button('Test connection')!, 'click'); await settle();
    expect(health()?.textContent).toContain('The connection test could not run. Try again.');
    expect(button('Test connection')?.disabled).toBe(false);
  });
});

// Breaks: a blocked attachment has no explanation anywhere once its message is gone.
it('shows the last failed scan in words, with its time and whether it can clear on its own', async () => {
  const at = Date.parse('2026-12-03T10:15:00Z');
  api.listScanners.mockResolvedValue({ success: true, data: [{ ...scanner, lastFailure: { reason: 'sign-in-rejected', transient: false, at } }] });
  await mount();
  const failure = mounted.find('[data-last-failure]');
  expect(failure?.getAttribute('data-last-failure')).toBe('sign-in-rejected');
  // On the clock the computer is set to, without seconds (LT-121).
  expect(failure?.textContent).toContain(`Last failed scan, ${dateAndTime(at)}:`);
  expect(failure?.textContent).toContain('This needs your attention');
});
