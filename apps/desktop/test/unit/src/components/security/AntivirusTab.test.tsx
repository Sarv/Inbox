// @vitest-environment happy-dom
import type { AntivirusSetupStatus } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AntivirusTab } from '../../../../../src/components/security/AntivirusTab';
import { cleanup, fire, render, settle, toggle, type Mounted } from '../../../../helpers/render';

// Security → Antivirus, the one place attachment scanning is set up (it took
// over from the setup pop-up). A regression here is scanning turned on without
// the user's consent or for the wrong mailbox, a cancelled or stale browser
// sign-in that still turns scanning on, a change of shared mailboxes saved
// without fresh consent, or a way out (turning off, restoring warnings) that
// silently does nothing.

const accounts = [{ id: 'work', name: 'Work', email: 'work@example.test' }, { id: 'personal', name: 'Personal', email: 'personal@example.test' }];
const off: AntivirusSetupStatus = { endpoint: '', configured: false, enabled: false, allowedAccountIds: [], allowBody: false, accounts };
const terms: AntivirusSetupStatus = {
  ...off, endpoint: 'https://av.sarv.com', operator: 'Sarv', region: 'India', privacyPolicyUrl: 'https://av.sarv.com/privacy',
  privacyTermsVersion: 'privacy-v1', metadataRetentionSeconds: 3600, contentLifetimeSeconds: 300, resultLifetimeSeconds: 900,
};
const on: AntivirusSetupStatus = { ...terms, configured: true, enabled: true, allowedAccountIds: ['work'] };

const api = {
  getSetup: vi.fn(),
  getUnscannedWarningPreferences: vi.fn(),
  resetUnscannedWarningPreference: vi.fn(),
  connectSarvOAuth: vi.fn(),
  completeSarvOAuth: vi.fn(),
  cancelSarvOAuth: vi.fn(),
  probe: vi.fn(),
  configure: vi.fn(),
  disable: vi.fn(),
};
let view: Mounted;

const button = (text: string) => view.all('button').find(element => element.textContent?.trim() === text) as HTMLButtonElement | undefined;
const checkbox = (text: string) => view.all('label').find(element => element.textContent?.includes(text))?.querySelector('input') as HTMLInputElement;
const mailboxSelect = () => view.find('select') as HTMLSelectElement;
const alertText = () => view.container.querySelector('[role="alert"]')?.textContent ?? '';
const choose = (select: HTMLSelectElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, value);
  fire(select, 'change');
};
const mount = async () => { view = render(<AntivirusTab />); await settle(); };
const signIn = async () => { fire(button('Sign in with Sarv')!, 'click'); await settle(); };

beforeEach(() => {
  vi.clearAllMocks();
  api.getSetup.mockResolvedValue({ success: true, data: off });
  api.getUnscannedWarningPreferences.mockResolvedValue({ success: true, data: { suppressedAccountIds: [] } });
  api.resetUnscannedWarningPreference.mockResolvedValue({ success: true });
  api.connectSarvOAuth.mockImplementation(async () => ({ success: true, data: { challenge: 'c1', setup: terms } }));
  api.completeSarvOAuth.mockResolvedValue({ success: true, data: on });
  api.cancelSarvOAuth.mockResolvedValue({ success: true });
  api.probe.mockResolvedValue({ success: true, data: { challenge: 'p1', setup: terms } });
  api.configure.mockResolvedValue({ success: true, data: on });
  api.disable.mockResolvedValue({ success: true, data: off });
  (window as unknown as { electronAPI: unknown }).electronAPI = { antivirus: api, app: { openExternal: vi.fn() } };
});
afterEach(() => cleanup());

describe('signing in (scanning off)', () => {
  // Breaks: scanning turns on without the browser sign-in, the scanner's terms
  // or the user's consent, or for a mailbox other than the one chosen.
  it('signs in with Sarv for the chosen mailbox, shows the terms, and turns on only after consent', async () => {
    await mount();
    expect(view.container.textContent).toContain('Scanning is off');
    choose(mailboxSelect(), 'personal');
    await signIn();
    expect(api.connectSarvOAuth).toHaveBeenCalledWith('personal');
    expect(view.container.querySelector('[aria-label="Scanner privacy details"]')?.textContent).toContain('personal@example.test');
    expect(button('Turn on scanning')!.disabled).toBe(true);
    toggle(checkbox('I agree to send attachments'));
    api.getSetup.mockResolvedValue({ success: true, data: { ...on, allowedAccountIds: ['personal'] } });
    api.completeSarvOAuth.mockResolvedValue({ success: true, data: { ...on, allowedAccountIds: ['personal'] } });
    fire(button('Turn on scanning')!, 'click');
    await settle();
    await settle(); // the save, then the re-read of the setup
    expect(api.completeSarvOAuth).toHaveBeenCalledWith({ challenge: 'c1', accountId: 'personal', attachmentConsent: true });
    expect(view.container.textContent).toContain('Scanning is on');
  });

  // Breaks: switching mailbox after signing in lets the first mailbox's sign-in
  // and consent turn scanning on for the second.
  it('forgets the sign-in and consent when the mailbox changes (multi-account)', async () => {
    await mount();
    await signIn();
    toggle(checkbox('I agree to send attachments'));
    choose(mailboxSelect(), 'personal');
    await settle();
    expect(button('Turn on scanning')).toBeUndefined();
    expect(api.cancelSarvOAuth).toHaveBeenCalled();
    await signIn();
    expect(api.connectSarvOAuth).toHaveBeenLastCalledWith('personal');
    expect(checkbox('I agree to send attachments').checked).toBe(false);
  });

  // Breaks: a browser sign-in that finishes after the user cancelled still
  // shows terms that can turn scanning on.
  it('cancels a sign-in in progress and ignores its late answer', async () => {
    let answer!: (value: unknown) => void;
    api.connectSarvOAuth.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await mount();
    fire(button('Sign in with Sarv')!, 'click');
    await settle();
    fire(button('Cancel sign-in')!, 'click');
    await settle();
    expect(api.cancelSarvOAuth).toHaveBeenCalled();
    expect(alertText()).toContain('Antivirus sign-in was cancelled. You can sign in again.');
    answer({ success: true, data: { challenge: 'late', setup: terms } });
    await settle();
    expect(button('Turn on scanning')).toBeUndefined();
  });

  // Breaks: a sign-in answered for another scanner or another mailbox is accepted.
  it.each([
    ['another scanner', { ...terms, endpoint: 'https://scanner.example.test' }],
    ['another mailbox', { ...terms, accounts: [accounts[1]!] }],
  ])('refuses a sign-in answered for %s', async (_case, setup) => {
    api.connectSarvOAuth.mockResolvedValue({ success: true, data: { challenge: 'c1', setup } });
    await mount();
    await signIn();
    expect(alertText()).toContain('Scanner access does not match this mailbox. Try again.');
    expect(button('Turn on scanning')).toBeUndefined();
  });

  // Breaks: a failed save (the scanner refused, a timeout) leaves the spent
  // sign-in looking usable, or shows scanning as on.
  it('needs a new sign-in after turning on fails', async () => {
    api.completeSarvOAuth.mockResolvedValue({ success: false, error: 'Scanner access was denied or expired.' });
    await mount();
    await signIn();
    toggle(checkbox('I agree to send attachments'));
    fire(button('Turn on scanning')!, 'click');
    await settle();
    expect(alertText()).toContain('Scanner access was denied or expired.');
    expect(button('Sign in with Sarv')).toBeDefined();
    expect(view.container.textContent).toContain('Scanning is off');
  });

  // Breaks: a saved sign-in the keychain cannot open is shown as "on", so the
  // user is never offered the sign-in that would restore scanning.
  it('offers sign-in when the saved sign-in is locked, and says scanning lasts this session without a keychain', async () => {
    api.getSetup.mockResolvedValue({ success: true, data: { ...on, savedCredentialsLocked: true, credentialStorage: 'session' } });
    await mount();
    expect(view.container.querySelector('[aria-label="Saved scanner sign-in"]')).not.toBeNull();
    expect(view.container.querySelector('[aria-label="Scanner credential storage"]')?.textContent).toContain('never saved to disk');
    expect(button('Sign in with Sarv')).toBeDefined();
  });

  // Breaks: a profile with no mail account can start a sign-in with no mailbox.
  it('asks for a mail account first when there is none', async () => {
    api.getSetup.mockResolvedValue({ success: true, data: { ...off, accounts: [] } });
    await mount();
    expect(view.container.textContent).toContain('Add a mail account before turning on scanning.');
    expect(button('Sign in with Sarv')!.disabled).toBe(true);
  });

  // Breaks: a setup that cannot be read looks like "scanning off" with a
  // working sign-in, instead of saying what went wrong.
  it('reports a setup that could not be read', async () => {
    api.getSetup.mockResolvedValue({ success: false, error: 'Profile locked.' });
    await mount();
    expect(alertText()).toContain('Profile locked.');
    // Regression: "Scanning is off. Add a mail account before turning on scanning." to
    // someone who has accounts, and scanning on: not read is not the same as none.
    expect(view.container.textContent).not.toContain('Scanning is off');
    expect(view.container.textContent).not.toContain('Add a mail account');
    expect(button('Sign in with Sarv')).toBeUndefined();

    api.getSetup.mockResolvedValue({ success: true, data: on });
    fire(button('Try again')!, 'click');
    await settle();
    expect(view.container.textContent).toContain('Scanning is on');
    expect(alertText()).toBe('');
  });
});

describe('the line under the heading', () => {
  const line = () => view.find('header p')!.textContent;
  // Breaks: "Attachments are scanned" above "Scanning is off", or above a scanner that cannot scan.
  it.each([
    ['is off', off, undefined],
    ['waits for a new sign-in', { ...on, signInRejected: true }, undefined],
    ['is locked', { ...on, savedCredentialsLocked: true }, undefined],
    ['is on, but its extension did not load', on, { extensionId: 'clamav-scan', available: false, granted: true }],
  ])('does not say attachments are scanned while scanning %s', async (_what, data, scanner) => {
    api.getSetup.mockResolvedValue({ success: true, data });
    (window as unknown as { electronAPI: { antivirus: object } }).electronAPI.antivirus = { ...api, listScanners: async () => ({ success: true, data: scanner ? [scanner] : [] }) };
    await mount();
    expect(line()).toBe('Attachments can be scanned at https://av.sarv.com before you view, open or save them, once scanning is set up.');
  });

  it('says so while it is on, and claims nothing while it is not known', async () => {
    api.getSetup.mockResolvedValue({ success: true, data: on });
    await mount();
    expect(line()).toBe('Attachments are scanned at https://av.sarv.com before you view, open or save them.');
    view.unmount();
    api.getSetup.mockResolvedValue({ success: false, error: 'Profile locked.' });
    await mount();
    expect(line()).toBe('Scanning of attachments before you view, open or save them.');
  });
});

describe('scanning on', () => {
  beforeEach(() => { api.getSetup.mockResolvedValue({ success: true, data: on }); });

  // Breaks: the approved mailboxes are changed without asking the scanner
  // again or without fresh consent, or email text sharing without its own consent.
  it('changes the approved mailboxes only with fresh terms and consent', async () => {
    await mount();
    expect(view.container.textContent).toContain('work@example.test');
    fire(button('Change approved mailboxes')!, 'click');
    await settle();
    expect(api.probe).toHaveBeenCalledWith('clamav-scan', 'https://av.sarv.com');
    toggle(checkbox('personal@example.test'));
    expect(button('Save mailboxes')!.disabled).toBe(true);
    toggle(checkbox('I agree to send attachments'));
    toggle(checkbox('Allow email body scanning'));
    expect(button('Save mailboxes')!.disabled).toBe(true);
    toggle(checkbox('I separately agree to share email body text'));
    fire(button('Save mailboxes')!, 'click');
    await settle();
    expect(api.configure).toHaveBeenCalledWith('clamav-scan', { challenge: 'p1', allowedAccountIds: ['work', 'personal'], allowBody: true, attachmentConsent: true, bodyConsent: true });
  });

  // Breaks: a scanner that cannot be reached opens an editor that cannot save.
  it('reports a scanner that cannot be reached when changing mailboxes', async () => {
    api.probe.mockResolvedValue({ success: false, error: 'Sarv Antivirus could not be reached.' });
    await mount();
    fire(button('Change approved mailboxes')!, 'click');
    await settle();
    expect(alertText()).toContain('could not be reached');
    expect(button('Save mailboxes')).toBeUndefined();
  });

  // Breaks: "Turn off scanning" leaves the scanner set up (so attachments keep
  // being sent), or a failure is shown as success.
  it('turns scanning off, and says so when it cannot', async () => {
    await mount();
    api.disable.mockResolvedValueOnce({ success: false, error: 'Could not remove the scanner sign-in.' });
    fire(button('Turn off scanning')!, 'click');
    await settle();
    expect(alertText()).toContain('Could not remove the scanner sign-in.');
    api.getSetup.mockResolvedValue({ success: true, data: off });
    fire(button('Turn off scanning')!, 'click');
    await settle();
    expect(api.disable).toHaveBeenLastCalledWith('clamav-scan');
    expect(view.container.textContent).toContain('Scanning is off');
  });

  // Breaks: the user cannot bring back a warning they hid for one mailbox, a
  // failed restore claims success, or an unreadable preference hides the tab.
  it('restores a hidden warning for one mailbox and reports a failed restore', async () => {
    api.getUnscannedWarningPreferences.mockResolvedValue({ success: true, data: { suppressedAccountIds: ['personal', 'gone'] } });
    await mount();
    const restore = view.byLabel('Show antivirus warnings again for personal@example.test');
    expect(view.all('[aria-label^="Show antivirus warnings again"]')).toHaveLength(1);
    api.resetUnscannedWarningPreference.mockResolvedValueOnce({ success: false });
    fire(restore, 'click');
    await settle();
    expect(alertText()).toContain('Could not restore antivirus warnings. Try again.');
    api.getUnscannedWarningPreferences.mockResolvedValue({ success: true, data: { suppressedAccountIds: [] } });
    fire(view.byLabel('Show antivirus warnings again for personal@example.test'), 'click');
    await settle();
    expect(api.resetUnscannedWarningPreference).toHaveBeenLastCalledWith('personal');
    expect(view.container.querySelector('[aria-label="Missing-setup warnings"]')).toBeNull();
  });

  // Breaks: a failed read of the hidden-warning preference stops the tab loading.
  it('still loads when the hidden-warning preference cannot be read', async () => {
    api.getUnscannedWarningPreferences.mockRejectedValue(new Error('unavailable'));
    await mount();
    expect(view.container.textContent).toContain('Scanning is on');
  });
});
