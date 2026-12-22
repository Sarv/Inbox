import { getLogLevel, setLogLevel, setLogSink, UserFacingError } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  frame: {}, sender: {} as { mainFrame?: unknown }, permissions: ['security:scan-attachments'] as string[], active: true,
  service: { getTrustedSetup: vi.fn(), probe: vi.fn(), configure: vi.fn(), onExtensionDisabled: vi.fn(), testConnection: vi.fn(), lastScanFailure: vi.fn() },
  serviceReady: true,
  warning: { snapshot: vi.fn(), respond: vi.fn(), read: vi.fn(), reset: vi.fn() },
  registeredAccounts: [{ id: 'account-a' }, { id: 'account-b' }],
  requireAccount: vi.fn(),
  onboarding: { setup: vi.fn(), connect: vi.fn(), complete: vi.fn(), cancel: vi.fn() },
}));

vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: (...args: any[]) => Promise<any>) => h.handlers.set(channel, handler) } }));
vi.mock('../../../../electron/shared', () => ({
  getMainWindow: () => ({ webContents: h.sender }),
  getExtensionManager: () => ({ getRegistry: () => ({
    get: (id: string) => id === 'clamav-scan' ? { grantedPermissions: h.permissions, enabled: h.active } : undefined,
    getLoaded: () => ({ manifest: { name: 'ClamAV Scan', permissions: [] } }),
    getAll: () => [{ id: 'clamav-scan', grantedPermissions: h.permissions, enabled: h.active }],
  }) }),
}));
vi.mock('../../../../electron/services/antivirus-scan-service', () => ({
  getAntivirusScanService: () => h.service,
  peekAntivirusScanService: () => (h.serviceReady ? h.service : undefined),
}));
vi.mock('../../../../electron/services/attachment-unscanned-warning', () => ({ getPendingUnscannedAttachmentWarning: h.warning.snapshot, respondUnscannedAttachmentWarning: h.warning.respond }));
vi.mock('../../../../electron/services/attachment-warning-preferences', () => ({ unscannedWarningPreferences: { read: h.warning.read, reset: h.warning.reset } }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => h.registeredAccounts }));
vi.mock('../../../../electron/services/account-target', () => ({ requireTargetAccountId: h.requireAccount }));
vi.mock('../../../../electron/services/antivirus-onboarding', () => ({
  getOnboardingScannerSetup: h.onboarding.setup, connectSarvScannerOAuth: h.onboarding.connect,
  completeSarvScannerOAuth: h.onboarding.complete, cancelSarvScannerOAuth: h.onboarding.cancel,
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerAntivirusHandlers } from '../../../../electron/ipc/antivirus-handlers';

/** Planted in thrown errors: a scanner's reply, a host and a path. None of it may reach an answer or app.log. */
const SENTINEL = 'sentinel: 403 from scanner.sentinel.test for /Users/sentinel/Library/core.db';

const trusted = () => ({ sender: h.sender, senderFrame: h.frame });
const call = (channel: string, event: unknown, ...args: unknown[]) => h.handlers.get(channel)!(event, 'clamav-scan', ...args);
const callWarning = (channel: string, event: unknown, ...args: unknown[]) => h.handlers.get(channel)!(event, ...args);

beforeEach(() => {
  vi.resetAllMocks(); h.handlers.clear(); h.sender = { mainFrame: h.frame }; h.permissions = ['security:scan-attachments']; h.active = true; h.serviceReady = true;
  h.service.lastScanFailure.mockReturnValue(null);
  h.service.getTrustedSetup.mockResolvedValue({ configured: false, accounts: [] });
  h.service.probe.mockResolvedValue({ challenge: 'synthetic-challenge', setup: {} });
  h.warning.snapshot.mockReturnValue(null); h.warning.respond.mockResolvedValue(undefined); h.warning.read.mockReturnValue(false);
  // The real one throws a user-facing sentence (AccountUnavailableError).
  h.requireAccount.mockImplementation((id: string) => { if (!h.registeredAccounts.some(account => account.id === id)) throw new UserFacingError('The attachment account is unavailable.'); return id; });
  registerAntivirusHandlers();
});

describe('trusted optional scanner onboarding IPC', () => {
  // Regression: extension frames could silently install scanner code or create reusable scanning credentials.
  it.each(['antivirus:getOnboardingSetup', 'antivirus:connectSarvOAuth', 'antivirus:completeSarvOAuth', 'antivirus:cancelSarvOAuth'])('blocks foreign frames for %s', async channel => {
    for (const event of [{ sender: h.sender, senderFrame: {} }, { sender: {}, senderFrame: h.frame }]) {
      expect(await callWarning(channel, event, 'account-a')).toMatchObject({ success: false, error: expect.stringContaining('Sarv Inbox') });
    }
    for (const method of Object.values(h.onboarding)) expect(method).not.toHaveBeenCalled();
  });

  // Regression: a fresh profile needs a trusted installation entry point without weakening sandbox extension permissions.
  it('allows setup inspection and explicit sign-in in the main frame even before the extension is installed', async () => {
    h.active = false; h.permissions = [];
    h.onboarding.setup.mockResolvedValue({ configured: false });
    expect(await callWarning('antivirus:getOnboardingSetup', trusted())).toEqual({ success: true, data: { configured: false } });
    expect(await callWarning('antivirus:connectSarvOAuth', trusted(), 'account-b')).toMatchObject({ success: true });
    expect(h.requireAccount).toHaveBeenCalledWith('account-b'); expect(h.onboarding.connect).toHaveBeenCalledWith('account-b');
    expect(await callWarning('antivirus:cancelSarvOAuth', trusted())).toMatchObject({ success: true });
    expect(h.onboarding.cancel).toHaveBeenCalledOnce();
  });

  // Regression: native OAuth transactions must bind to an existing explicit mailbox and actual attachment consent.
  it('validates account, opaque challenge and privacy consent before finalization', async () => {
    for (const value of [undefined, '', 42, 'x'.repeat(129), 'removed-account']) {
      expect(await callWarning('antivirus:connectSarvOAuth', trusted(), value)).toMatchObject({ success: false });
    }
    for (const value of [undefined, 42, {}, { challenge: '', accountId: 'account-a', attachmentConsent: true },
      { challenge: 'x'.repeat(129), accountId: 'account-a', attachmentConsent: true },
      { challenge: 'challenge', accountId: 'account-a', attachmentConsent: false },
      { challenge: 'challenge', accountId: 'removed-account', attachmentConsent: true }]) {
      expect(await callWarning('antivirus:completeSarvOAuth', trusted(), value)).toMatchObject({ success: false });
    }
    expect(h.onboarding.connect).not.toHaveBeenCalled(); expect(h.onboarding.complete).not.toHaveBeenCalled();
    const request = { challenge: 'synthetic-challenge', accountId: 'account-a', attachmentConsent: true };
    expect(await callWarning('antivirus:completeSarvOAuth', trusted(), request)).toMatchObject({ success: true });
    expect(h.onboarding.complete).toHaveBeenCalledWith(request);
  });
});

// Breaks: extension/secondary frames answer warnings or change remembered decisions, or reset follows the active mailbox.
describe('trusted custom antivirus warning IPC', () => {
  it.each(['antivirus:getPendingUnscannedWarning', 'antivirus:respondUnscannedWarning', 'antivirus:getUnscannedWarningPreferences', 'antivirus:resetUnscannedWarningPreference'])('rejects foreign frames and windows for %s', async channel => {
    for (const event of [{ sender: h.sender, senderFrame: {} }, { sender: { mainFrame: h.frame }, senderFrame: h.frame }]) {
      expect(await callWarning(channel, event, 'account-a')).toMatchObject({ success: false, error: expect.stringContaining('Sarv Inbox') });
    }
    expect(h.warning.snapshot).not.toHaveBeenCalled(); expect(h.warning.respond).not.toHaveBeenCalled();
    expect(h.warning.read).not.toHaveBeenCalled(); expect(h.warning.reset).not.toHaveBeenCalled();
  });

  it('recovers the host-owned active popup and forwards only an opaque response through the trusted main frame', async () => {
    const payload = { id: 'synthetic-opaque-id', filename: 'arakiri_A_50186774_/_3.pdf', accountId: 'account-b', action: 'view' };
    h.warning.snapshot.mockReturnValue(payload); h.active = false; h.permissions = [];
    expect(await callWarning('antivirus:getPendingUnscannedWarning', trusted())).toEqual({ success: true, data: payload });
    const response = { id: payload.id, choice: 'continue', dontShowAgain: true };
    expect(await callWarning('antivirus:respondUnscannedWarning', trusted(), response)).toMatchObject({ success: true });
    expect(h.warning.respond).toHaveBeenCalledWith(response);
    // The warning service words this for the user (a UserFacingError), so it is shown as it is.
    h.warning.respond.mockRejectedValue(new UserFacingError('This antivirus warning is no longer available.'));
    expect(await callWarning('antivirus:respondUnscannedWarning', trusted(), response)).toMatchObject({ success: false, error: expect.stringContaining('no longer available') });
  });

  it('lists suppression only for registered accounts and resets an explicit account without scanner permission', async () => {
    h.warning.read.mockImplementation((id: string) => id === 'account-b'); h.active = false; h.permissions = [];
    expect(await callWarning('antivirus:getUnscannedWarningPreferences', trusted())).toEqual({ success: true, data: { suppressedAccountIds: ['account-b'] } });
    expect(await callWarning('antivirus:resetUnscannedWarningPreference', trusted(), 'account-b')).toMatchObject({ success: true });
    expect(h.requireAccount).toHaveBeenCalledWith('account-b'); expect(h.warning.reset).toHaveBeenCalledWith('account-b');
    h.warning.reset.mockClear();
    for (const accountId of [undefined, '', 42, 'removed-account']) {
      expect(await callWarning('antivirus:resetUnscannedWarningPreference', trusted(), accountId)).toMatchObject({ success: false });
    }
    expect(h.warning.reset).not.toHaveBeenCalled();
  });

  it('surfaces broken preference stores and non-Error failures instead of silently bypassing warnings', async () => {
    h.warning.read.mockImplementation(() => { throw new Error('Store unreadable'); });
    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    expect(await callWarning('antivirus:getUnscannedWarningPreferences', trusted())).toMatchObject({ success: false, error: 'Could not load your antivirus warning settings.' });
    h.warning.reset.mockImplementation(() => { throw null; });
    // Changed deliberately (CASA 6.2.1): each channel now has its own fallback sentence.
    expect(await callWarning('antivirus:resetUnscannedWarningPreference', trusted(), 'account-b')).toMatchObject({ success: false, error: 'Could not restore antivirus warnings. Try again.' });
  });
});

describe('trusted antivirus setup IPC', () => {
  it('permits setup details only in the current main app frame', async () => {
    expect(await call('antivirus:getSetup', trusted())).toEqual({ success: true, data: { configured: false, accounts: [] } });
    expect(h.service.getTrustedSetup).toHaveBeenCalledWith('clamav-scan');
    h.service.getTrustedSetup.mockClear();
    expect(await call('antivirus:getSetup', { sender: h.sender, senderFrame: {} })).toMatchObject({ success: false, error: expect.stringMatching(/Sarv Inbox/) });
    expect(await call('antivirus:getSetup', { sender: { mainFrame: h.frame }, senderFrame: h.frame })).toMatchObject({ success: false });
    expect(h.service.getTrustedSetup).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'permission-revoked'] as const)('rejects %s extensions before touching credentials', async state => {
    if (state === 'disabled') h.active = false; else h.permissions = [];
    expect(await call('antivirus:probe', trusted(), 'https://scanner.test', 'synthetic-test-key')).toMatchObject({ success: false, error: expect.stringMatching(/turned off or lacks/) });
    expect(h.service.probe).not.toHaveBeenCalled();
  });

  it('requires a separately granted body permission for body consent', async () => {
    const input = { challenge: 'synthetic-challenge', allowedAccountIds: ['account-b'], allowBody: true, attachmentConsent: true, bodyConsent: true };
    expect(await call('antivirus:configure', trusted(), input)).toMatchObject({ success: false });
    expect(h.service.configure).not.toHaveBeenCalled();
    h.permissions.push('security:scan-body');
    expect(await call('antivirus:configure', trusted(), input)).toMatchObject({ success: true });
    expect(h.service.configure).toHaveBeenCalledWith('clamav-scan', input);
  });

  it('rejects oversized and non-string endpoint or credential input', async () => {
    for (const args of [[{}, 'synthetic-test-key'], ['https://scanner.test', {}], ['x'.repeat(2049), 'synthetic-test-key'], ['https://scanner.test', 'x'.repeat(8193)]]) {
      expect(await call('antivirus:probe', trusted(), ...args)).toMatchObject({ success: false });
    }
    expect(h.service.probe).not.toHaveBeenCalled();
    expect(await call('antivirus:configure', trusted(), { challenge: 12, allowBody: false })).toMatchObject({ success: false });
    expect(h.service.configure).not.toHaveBeenCalled();
  });

  it('revokes saved consent through the host when disabled from setup', async () => {
    expect(await call('antivirus:disable', trusted())).toMatchObject({ success: true });
    expect(h.service.onExtensionDisabled).toHaveBeenCalledWith('clamav-scan');
  });
});

// Breaks: Security → Attachment scanning shows for a turned-off scanner, is reachable from an
// extension frame, or a connection test runs for a scanner that is off or lacks its permission.
describe('Security page scanner IPC', () => {
  it('lists enabled scanners with their last failure only to the main app frame', async () => {
    const failure = { reason: 'sign-in-rejected', transient: false, at: 1 };
    h.service.lastScanFailure.mockReturnValue(failure);
    expect(await callWarning('antivirus:listScanners', trusted())).toEqual({ success: true,
      data: [{ extensionId: 'clamav-scan', name: 'ClamAV Scan', available: true, granted: true, lastFailure: failure }] });
    expect(h.service.lastScanFailure).toHaveBeenCalledWith('clamav-scan');
    for (const event of [{ sender: h.sender, senderFrame: {} }, { sender: { mainFrame: h.frame }, senderFrame: h.frame }]) {
      expect(await callWarning('antivirus:listScanners', event)).toMatchObject({ success: false, error: expect.stringContaining('Sarv Inbox') });
    }
  });

  it('lists nothing while the scanner is off, and a permission problem without hiding the scanner', async () => {
    h.active = false;
    expect(await callWarning('antivirus:listScanners', trusted())).toEqual({ success: true, data: [] });
    h.active = true; h.permissions = []; h.serviceReady = false;
    expect(await callWarning('antivirus:listScanners', trusted())).toMatchObject({ success: true,
      data: [{ extensionId: 'clamav-scan', granted: false, lastFailure: null }] });
  });

  it('runs a connection test only for an enabled, permitted scanner from the main frame', async () => {
    h.service.testConnection.mockResolvedValue({ ok: true, checkedAt: 1, engine: { name: 'ClamAV', version: '1', signatureVersion: '2', signaturesUpdatedAt: 'x' } });
    expect(await call('antivirus:testConnection', trusted())).toMatchObject({ success: true, data: { ok: true } });
    expect(h.service.testConnection).toHaveBeenCalledExactlyOnceWith('clamav-scan');
    h.service.testConnection.mockClear();
    expect(await call('antivirus:testConnection', { sender: h.sender, senderFrame: {} })).toMatchObject({ success: false });
    h.active = false;
    expect(await call('antivirus:testConnection', trusted())).toMatchObject({ success: false, error: expect.stringMatching(/turned off or lacks/) });
    h.active = true; h.permissions = [];
    expect(await call('antivirus:testConnection', trusted())).toMatchObject({ success: false });
    expect(h.service.testConnection).not.toHaveBeenCalled();
  });
});

// CASA 6.2.1: a caught error's text never reaches the window. Before 1.5.4
// these handlers answered `error.message`, so a scanner's reply, a resolver's
// host name or a store's path could be shown (and copied into a bug report).
// What breaks if this fails: that text is answered again, a channel loses its
// own sentence, a sentence the services wrote for the user stops reaching it,
// or a failure leaves no line (or the text) in app.log.
describe('a failure answers a fixed sentence, never the error text', () => {
  let logs: CapturedLogs;
  beforeEach(() => { logs = captureLogs({ setLogSink, setLogLevel, getLogLevel }); });
  afterEach(() => logs.stop());
  const leak = () => Object.assign(new Error(SENTINEL), { code: 'EXT_SENTINEL' });

  it.each([
    ['antivirus:getSetup', () => h.service.getTrustedSetup.mockRejectedValue(leak()), [], 'Could not load the scanner setup.'],
    ['antivirus:probe', () => h.service.probe.mockRejectedValue(leak()), ['https://scanner.test'], 'Could not check the scanner.'],
    ['antivirus:configure', () => h.service.configure.mockRejectedValue(leak()), [{ challenge: 'c', allowBody: false }], 'Could not turn on scanning.'],
    ['antivirus:disable', () => h.service.onExtensionDisabled.mockRejectedValue(leak()), [], 'Could not turn off scanning.'],
    ['antivirus:testConnection', () => h.service.testConnection.mockRejectedValue(leak()), [], 'Could not test the scanner connection.'],
  ] as const)('%s answers its own sentence', async (channel, arrange, args, sentence) => {
    arrange();
    const answer = await call(channel, trusted(), ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(logs.lines.filter(line => line.includes(`${channel} failed`))).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  it.each([
    ['antivirus:listScanners', () => h.service.lastScanFailure.mockImplementation(() => { throw leak(); }), [], 'Could not load your scanners.'],
    ['antivirus:getPendingUnscannedWarning', () => h.warning.snapshot.mockImplementation(() => { throw leak(); }), [], 'Could not load the antivirus warning.'],
    ['antivirus:respondUnscannedWarning', () => h.warning.respond.mockRejectedValue(leak()), [{ id: 'x', choice: 'cancel', dontShowAgain: false }], 'The antivirus warning could not be updated.'],
    ['antivirus:getOnboardingSetup', () => h.onboarding.setup.mockRejectedValue(leak()), [], 'Could not load the scanner setup.'],
    ['antivirus:connectSarvOAuth', () => h.onboarding.connect.mockRejectedValue(leak()), ['account-a'], 'Scanner sign-in failed. Retry or skip for now.'],
    ['antivirus:completeSarvOAuth', () => h.onboarding.complete.mockRejectedValue(leak()),
      [{ challenge: 'c', accountId: 'account-a', attachmentConsent: true }], 'Antivirus could not be turned on. Retry or skip for now.'],
    ['antivirus:cancelSarvOAuth', () => h.onboarding.cancel.mockRejectedValue(leak()), [], 'Could not cancel the scanner sign-in.'],
  ] as const)('%s answers its own sentence', async (channel, arrange, args, sentence) => {
    arrange();
    const answer = await callWarning(channel, trusted(), ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(logs.lines.filter(line => line.includes(`${channel} failed`))).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // The setup services word what the user must act on (a refused credential,
  // a missing key store, a cancelled sign-in): that sentence, and its code,
  // still reach the setup dialog.
  it('shows a sentence the services wrote for the user, with its code', async () => {
    h.service.probe.mockRejectedValue(new UserFacingError('The scanner rejected this credential.'));
    expect(await call('antivirus:probe', trusted(), 'https://scanner.test')).toEqual({ success: false, error: 'The scanner rejected this credential.' });
    h.onboarding.connect.mockRejectedValue(new UserFacingError('Antivirus sign-in was cancelled. You can retry or skip for now.', { code: 'CANCELLED' }));
    expect(await callWarning('antivirus:connectSarvOAuth', trusted(), 'account-a')).toEqual({
      success: false, error: 'Antivirus sign-in was cancelled. You can retry or skip for now.', code: 'CANCELLED',
    });
  });

  // A scanner that cannot be reached is worded as the network failure it is,
  // without the host the resolver's message names.
  it('words an unreachable scanner as a network failure', async () => {
    h.service.probe.mockRejectedValue(Object.assign(new Error(`getaddrinfo ENOTFOUND ${SENTINEL}`), { code: 'ENOTFOUND' }));
    const answer = await call('antivirus:probe', trusted(), 'https://scanner.test');
    expect(answer).toMatchObject({ success: false, code: 'NETWORK_UNREACHABLE' });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
  });
});
