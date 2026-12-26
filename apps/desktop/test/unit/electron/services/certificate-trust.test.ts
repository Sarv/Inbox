import { getLogLevel, setLogLevel, setLogSink, type CertificateInspection, type IMAPConfig, type PresentedCertificate } from '@sarvinbox/core';
import type { MessageBoxOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CASA 4.1.2 in main: which certificate a password account's server may
 * present, who decides, and WHEN the question may be asked. What breaks if this
 * file fails:
 * - the trust question pops up for a connect the user did not start (a
 *   focus/online reconnect on café Wi-Fi), so one click pins an attacker's
 *   certificate and the retry sends the password;
 * - the window can raise the dialog over and over, or arm it for another
 *   account or transport;
 * - after the user switched accounts during the dialog, the retry connects
 *   one account's credentials on the other's connection;
 * - the dialog's account name or "set to accept any certificate" wording comes
 *   from the window's config instead of main's records;
 * - a new certificate silently replaces one already trusted for that transport;
 * - an approval the vault could not write is reported as trusted;
 * - a pin the window put on a config is dialled, or a pin applies to another
 *   account, transport, host or port; an unreadable vault reads as "trusted";
 * - an expired certificate can be approved;
 * - the password, a fingerprint or a host reaches app.log.
 *
 * The vault is REAL (over the fake core DB, whose `setBlob` here swallows a
 * failed write exactly as the real one does); the registry, the network
 * inspection, the dialog and the clock are stubbed.
 */

const h = vi.hoisted(() => ({
  registry: [] as Array<{ id: string; email: string }>,
  registryThrows: false,
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/sarvinbox-cert-trust-test', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s: string) => Buffer.from(`${process.platform === 'linux' ? 'v11' : ''}enc(${s})`, 'utf8'),
    decryptString: (b: Buffer) => /^(?:v11)?enc\((.*)\)$/s.exec(b.toString('utf8'))![1],
  },
  BrowserWindow: { fromWebContents: (sender: unknown) => ({ sender, isDestroyed: () => false }) },
  dialog: {},
}));
vi.mock('../../../../electron/services/core-db', async () => {
  const fake = await import('../../../../electron/services/__testing__/fake-core-db');
  // The real setBlob logs a failed write and returns; only writeBlob throws.
  return { ...fake, setBlob: (key: string, data: Buffer) => { try { fake.setBlob(key, data); } catch { /* swallowed, like core-db */ } } };
});
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => {
    if (h.registryThrows) throw new Error('registry unreadable');
    return h.registry;
  },
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { resetFakeCoreDb, state as dbState } from '../../../../electron/services/__testing__/fake-core-db';
import {
  ACCOUNT_CHANGED_DURING_REVIEW,
  applyCertificatePin,
  armCertificateReview,
  certificateDeclinedMessage,
  findCertificatePin,
  listAccountCertificates,
  removeAccountCertificate,
  requestCertificateTrust,
  requestingWindow,
  resetCertificateTrustForTest,
  REVIEW_ARM_INTERVAL_MS,
  REVIEW_ARM_TTL_MS,
  REVIEW_ARMS_PER_MINUTE,
  setCertificateTrustDepsForTest,
  takeCertificateReview,
  trustDialogOptions,
  withCertificateApproval,
  type CertificateTrustRequest,
} from '../../../../electron/services/certificate-trust';
import { getAccountSecrets, setAccountCertificatePin, setAccountSecrets } from '../../../../electron/services/secure-credential-store';

const FP = Array.from({ length: 32 }, (_, i) => (i + 16).toString(16).toUpperCase().padStart(2, '0')).join(':');
const OTHER_FP = FP.replace(/^10/, 'EE');
const START = Date.parse('2026-11-28T12:00:00Z');
const PASSWORD = 'sentinel-password-7d1c';

const leaf = (over: Partial<PresentedCertificate> = {}): PresentedCertificate => ({
  pem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----\n',
  sha256: FP,
  subject: 'CN=imap.office.lan\nO=Office',
  issuer: 'CN=imap.office.lan\nO=Office',
  validFrom: 'Nov  1 00:00:00 2026 GMT',
  validTo: 'Nov  1 00:00:00 2027 GMT',
  notBefore: Date.parse('2026-11-01T00:00:00Z'),
  notAfter: Date.parse('2027-11-01T00:00:00Z'),
  ...over,
});
const inspection = (over: Partial<CertificateInspection> = {}): CertificateInspection => ({ leaf: leaf(), systemTrusted: false, systemError: 'DEPTH_ZERO_SELF_SIGNED_CERT', ...over });
const PIN = (over: Record<string, unknown> = {}) => ({
  host: 'imap.office.lan', port: 993, sha256: FP, pem: leaf().pem, approvedAt: 1,
  subject: 'CN=imap.office.lan', issuer: 'CN=imap.office.lan', validFrom: 'a', validTo: 'b', ...over,
});

const request = (over: Partial<CertificateTrustRequest> = {}): CertificateTrustRequest => ({
  kind: 'imap', ids: ['acct-a'], host: 'imap.office.lan', port: 993, security: 'ssl', window: null, ...over,
});
const REFUSED = { success: false, error: 'not trusted', code: 'CERTIFICATE_UNTRUSTED', retryable: false };

let now = START;
const inspect = vi.fn(async (_target: unknown) => inspection());
const showMessageBox = vi.fn(async (_window: unknown, _options: MessageBoxOptions) => ({ response: 0 }));
const shown = (call = 0) => showMessageBox.mock.calls[call][1] as MessageBoxOptions & { detail: string; message: string; buttons: string[] };
let restore: () => void;
let logs: CapturedLogs;

beforeEach(() => {
  now = START;
  h.registry = [];
  h.registryThrows = false;
  resetFakeCoreDb();
  resetCertificateTrustForTest();
  inspect.mockReset().mockImplementation(async () => inspection());
  showMessageBox.mockReset().mockResolvedValue({ response: 0 });
  restore = setCertificateTrustDepsForTest({ inspect, showMessageBox, now: () => now });
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => {
  logs.stop();
  restore();
});

/** The user pressed Reconnect for acct-a (IMAP), and that connect was refused over the certificate. */
async function armedRefusedConnect(over: Partial<CertificateTrustRequest> = {}, then: object = { success: true }) {
  const req = request(over);
  expect(armCertificateReview(req.ids[0], req.kind)).toBe('armed');
  now += REVIEW_ARM_INTERVAL_MS; // so a test can arm the same pair again
  const attempt = vi.fn().mockResolvedValueOnce(REFUSED).mockResolvedValue(then);
  return { result: await withCertificateApproval(attempt, () => req), attempt };
}

describe('when the question may be asked (armed connects only)', () => {
  // THE finding of the review. Breaks: a focus/online reconnect, a background
  // sync or the pool meeting an attacker's certificate pops up "Trust …?"
  // unprompted; one click pins it and the retry sends the password.
  it('never asks for a connect nobody armed: the refusal comes back at once, unfetched', async () => {
    const attempt = vi.fn().mockResolvedValue(REFUSED);
    await expect(withCertificateApproval(attempt, () => request())).resolves.toEqual(REFUSED);
    expect(attempt).toHaveBeenCalledOnce();
    expect(inspect).not.toHaveBeenCalled();
    expect(showMessageBox).not.toHaveBeenCalled();
  });

  // Breaks: a self-signed server can never be approved, or approving does not reconnect.
  it('asks for an armed connect, stores the pin on Trust and dials once more', async () => {
    const { result, attempt } = await armedRefusedConnect();
    expect(result).toEqual({ success: true });
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(showMessageBox).toHaveBeenCalledOnce();
    expect((await getAccountSecrets('acct-a'))?.certificates?.imap).toMatchObject({ host: 'imap.office.lan', port: 993, sha256: FP });
  });

  // Breaks: an arm survives its connect, so the NEXT automatic reconnect
  // (minutes later, on another network) still asks.
  it('uses the arm up on the next connect, whatever its outcome', async () => {
    armCertificateReview('acct-a', 'imap');
    await withCertificateApproval(async () => ({ success: true }), () => request());
    await expect(withCertificateApproval(async () => REFUSED, () => request())).resolves.toEqual(REFUSED);
    expect(showMessageBox).not.toHaveBeenCalled();
  });

  // Breaks: arming one account (or transport) lets another one's automatic
  // connect ask.
  it('is bound to the account and transport it was armed for', async () => {
    armCertificateReview('acct-a', 'smtp');
    armCertificateReview('acct-b', 'imap');
    await expect(withCertificateApproval(async () => REFUSED, () => request())).resolves.toEqual(REFUSED);
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(takeCertificateReview('acct-a', 'smtp')).toBe(true);
    expect(takeCertificateReview('acct-b', 'imap')).toBe(true);
    expect(takeCertificateReview(undefined, 'imap')).toBe(false);
  });

  // Breaks: an arm left behind (the connect never came) makes an automatic
  // connect much later ask.
  it('lapses after a minute', () => {
    armCertificateReview('acct-a', 'imap');
    now += REVIEW_ARM_TTL_MS + 1;
    expect(takeCertificateReview('acct-a', 'imap')).toBe(false);
  });

  // Breaks: a compromised window raises the modal dialog over and over (arm,
  // connect, repeat), or fans out over fabricated account ids.
  it('is rate-limited per account+transport and overall', () => {
    expect(armCertificateReview('acct-a', 'imap')).toBe('armed');
    expect(armCertificateReview('acct-a', 'imap')).toBe('too-soon');
    now += REVIEW_ARM_INTERVAL_MS - 1;
    expect(armCertificateReview('acct-a', 'imap')).toBe('too-soon');
    expect(armCertificateReview('acct-a', 'smtp')).toBe('armed');
    now += 1;
    expect(armCertificateReview('acct-a', 'imap')).toBe('armed');
    resetCertificateTrustForTest();
    for (let i = 0; i < REVIEW_ARMS_PER_MINUTE; i++) expect(armCertificateReview(`acct-${i}`, 'imap')).toBe('armed');
    expect(armCertificateReview('acct-fresh', 'imap')).toBe('too-soon');
    now += 60_001;
    expect(armCertificateReview('acct-fresh', 'imap')).toBe('armed');
  });

  // Breaks: Cancel connects anyway, or reads as a retryable blip.
  it('returns the settled refusal on Cancel, without dialling again', async () => {
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    const { result, attempt } = await armedRefusedConnect();
    expect(result).toEqual({ success: false, error: certificateDeclinedMessage('imap.office.lan', 993), retryable: false, code: 'CERTIFICATE_UNTRUSTED' });
    expect(certificateDeclinedMessage('imap.office.lan', 993)).toContain('Settings → Accounts');
    expect(attempt).toHaveBeenCalledOnce();
    expect((await getAccountSecrets('acct-a'))?.certificates).toBeUndefined();
  });

  // Breaks: the user switches accounts while the dialog is open, and the retry
  // connects account A's credentials on account B's engine or SMTP client.
  it('does not retry when the account on screen changed during the question', async () => {
    let onScreen = 'acct-a';
    showMessageBox.mockImplementationOnce(async () => { onScreen = 'acct-b'; return { response: 0 }; });
    armCertificateReview('acct-a', 'imap');
    const attempt = vi.fn().mockResolvedValueOnce(REFUSED).mockResolvedValue({ success: true });
    const result = await withCertificateApproval(attempt, () => request(), { sameTarget: () => onScreen });
    expect(result).toEqual({ success: false, error: ACCOUNT_CHANGED_DURING_REVIEW, retryable: true, code: 'CERTIFICATE_UNTRUSTED' });
    expect(attempt).toHaveBeenCalledOnce();
    // The approval itself was the user's and stands; the next reconnect uses it.
    expect((await getAccountSecrets('acct-a'))?.certificates?.imap?.sha256).toBe(FP);
  });

  // Breaks: a second refusal (the certificate changed between question and
  // retry) opens a second dialog; OAuth or other failures open one at all.
  it('asks at most once per connect, and never for OAuth or other failures', async () => {
    armCertificateReview('acct-a', 'imap');
    const again = vi.fn().mockResolvedValue(REFUSED);
    await expect(withCertificateApproval(again, () => request())).resolves.toEqual(REFUSED);
    expect(again).toHaveBeenCalledTimes(2);
    expect(showMessageBox).toHaveBeenCalledOnce();
    now += REVIEW_ARM_INTERVAL_MS;
    armCertificateReview('acct-a', 'imap');
    await expect(withCertificateApproval(async () => REFUSED, () => null)).resolves.toEqual(REFUSED);
    await expect(withCertificateApproval(async () => ({ success: false, error: 'x', code: 'STARTTLS_UNAVAILABLE' }), () => request())).resolves.toMatchObject({ code: 'STARTTLS_UNAVAILABLE' });
    expect(showMessageBox).toHaveBeenCalledOnce();
  });
});

describe('requestCertificateTrust — the question, asked in main', () => {
  // Breaks: approving stores something other than what the user saw, or binds
  // it to the wrong server — the core of "trust this specific certificate".
  it('shows the presented certificate and, on Trust, stores exactly it for this account, transport, host and port', async () => {
    await expect(requestCertificateTrust(request())).resolves.toEqual({ outcome: 'retry' });
    expect(inspect).toHaveBeenCalledWith({ host: 'imap.office.lan', port: 993, security: 'ssl', protocol: 'imap' });
    expect(shown().buttons).toEqual(['Trust this certificate', 'Cancel']);
    expect(shown().defaultId).toBe(1);
    expect(shown().cancelId).toBe(1);
    for (const text of ['imap.office.lan:993', 'Issued to: CN=imap.office.lan, O=Office', 'Issued by: CN=imap.office.lan, O=Office', 'Valid from: Nov  1 00:00:00 2026 GMT', 'Valid until: Nov  1 00:00:00 2027 GMT', FP]) {
      expect(shown().detail).toContain(text);
    }
    expect((await getAccountSecrets('acct-a'))?.certificates?.imap).toEqual({
      host: 'imap.office.lan', port: 993, sha256: FP, pem: leaf().pem, approvedAt: START,
      subject: leaf().subject, issuer: leaf().issuer, validFrom: leaf().validFrom, validTo: leaf().validTo,
    });
  });

  // Breaks: the dialog names an account the window chose (a compromised
  // window labelling an attacker's server as the user's bank mail).
  it('names the account from main\'s registry only, and no account when it has none', async () => {
    h.registry = [{ id: 'acct-a', email: 'me@office.lan' }];
    await requestCertificateTrust(request());
    expect(shown(0).detail).toContain('Account: me@office.lan');
    h.registry = [];
    await requestCertificateTrust(request({ ids: ['acct-new'] }));
    expect(shown(1).detail).not.toContain('Account:');
    h.registryThrows = true;
    await requestCertificateTrust(request({ ids: ['acct-x'] }));
    expect(shown(2).detail).not.toContain('Account:');
  });

  // Breaks: the dialog is not modal to the window that asked (it can hide
  // behind it), or an IPC event without a window breaks the flow.
  it('parents the dialog on the requesting window when there is one', async () => {
    const window = requestingWindow({ sender: 'web-contents' });
    await requestCertificateTrust(request({ window }));
    expect(showMessageBox.mock.calls[0][0]).toBe(window);
    expect(requestingWindow({})).toBeNull();
    expect(requestingWindow(undefined)).toBeNull();
  });

  // Breaks: two armed connects of one server (probe + connect) open two dialogs.
  it('asks once for concurrent questions about the same server', async () => {
    let answer!: (value: { response: number }) => void;
    showMessageBox.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const all = Promise.all([requestCertificateTrust(request()), requestCertificateTrust(request())]);
    await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
    answer({ response: 0 });
    expect(await all).toEqual([{ outcome: 'retry' }, { outcome: 'retry' }]);
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  // Breaks: an expired (or not yet valid) certificate is offered for approval.
  it.each([
    ['expired', leaf({ notAfter: START - 1 }), 'has expired'],
    ['not-yet-valid', leaf({ notBefore: START + 1 }), 'is not valid yet'],
  ])('cannot approve a certificate that is %s: says so, with no Trust button', async (_label, presented, wording) => {
    inspect.mockResolvedValueOnce(inspection({ leaf: presented }));
    await expect(requestCertificateTrust(request())).resolves.toMatchObject({ outcome: 'refused', retryable: false, message: expect.stringContaining(wording) });
    expect(shown().buttons).toEqual(['OK']);
    expect(shown().type).toBe('error');
    expect((await getAccountSecrets('acct-a'))?.certificates).toBeUndefined();
  });

  // Breaks: a server that cannot be reached for inspection is either trusted
  // or permanently refused, instead of "try again".
  it('settles retryably, without a dialog, when the certificate cannot be fetched', async () => {
    const { CertificateInspectionError } = await import('@sarvinbox/core');
    inspect.mockRejectedValueOnce(new CertificateInspectionError('slow', 'too-slow'));
    await expect(requestCertificateTrust(request())).resolves.toMatchObject({ outcome: 'refused', retryable: true });
    inspect.mockRejectedValueOnce(new Error('boom'));
    await expect(requestCertificateTrust(request())).resolves.toMatchObject({ outcome: 'refused', retryable: true });
    expect(showMessageBox).not.toHaveBeenCalled();
  });

  // THE unreadable-store rule. Breaks: a locked or broken vault reads as "no
  // pin yet", the user approves, and the write replaces every other account's
  // secrets.
  it('approves nothing into a vault that cannot be read', async () => {
    await setAccountSecrets('acct-other', { imap: { password: PASSWORD, host: 'imap.other.lan' } });
    dbState.fail.add('blob-read');
    await expect(requestCertificateTrust(request())).resolves.toMatchObject({ outcome: 'refused', retryable: true });
    expect(showMessageBox).not.toHaveBeenCalled();
    dbState.fail.delete('blob-read');
    await expect(getAccountSecrets('acct-other')).resolves.toMatchObject({ imap: { password: PASSWORD } });
  });

  // Review item 5. Breaks: the vault's ordinary write (setBlob) swallows a
  // failed write, so an approval that was never stored is reported as trusted
  // and the retry dials without a pin. The pin is written with the throwing
  // writeBlob; the control shows an ordinary write would have "succeeded".
  it('reports an approval it could not write, retryably, though an ordinary vault write would not notice', async () => {
    dbState.failBlobWrite = true;
    await expect(setAccountSecrets('acct-a', { imap: { password: PASSWORD, host: 'imap.office.lan' } })).resolves.toBeUndefined();
    await expect(requestCertificateTrust(request())).resolves.toMatchObject({ outcome: 'refused', retryable: true, message: expect.stringContaining('could not save') });
    dbState.failBlobWrite = false;
    expect((await getAccountSecrets('acct-a'))?.certificates).toBeUndefined();
  });

  // Review item 2 (CASA 4.1.2 migration). Breaks: the "was set to accept any
  // certificate" wording follows the window's config (absent for a compromised
  // window's own server, or forged onto anything) instead of main's vault.
  it('tells a migrated "allow self-signed" account why it is asked, from the saved password only', async () => {
    const forged = { ...request(), legacyInsecureTLS: true, accountLabel: 'bank@example.com' } as CertificateTrustRequest;
    await requestCertificateTrust(forged);
    expect(shown(0).detail).not.toContain('accept any certificate');
    expect(shown(0).detail).not.toContain('bank@example.com');
    resetFakeCoreDb();
    dbState.blobs.set('secure-credentials', Buffer.from(`PLAIN1:${JSON.stringify({ 'acct-a': { imap: { password: PASSWORD, host: 'imap.office.lan', allowInsecureTLS: true, allowPlaintext: false } } })}`));
    await requestCertificateTrust(request());
    expect(shown(1).detail).toContain('was set to accept any certificate');
    // Approving retires the switch from the saved password.
    expect((await getAccountSecrets('acct-a'))?.imap).not.toHaveProperty('allowInsecureTLS');
  });

  // Breaks: a changed certificate (renewal, or interception) is presented as a
  // first approval, and replaces the pin without warning.
  it('warns that the certificate CHANGED for the same server, and replaces the pin only on Trust', async () => {
    await setAccountCertificatePin('acct-a', 'imap', PIN());
    inspect.mockResolvedValue(inspection({ leaf: leaf({ sha256: OTHER_FP, pem: 'NEW-PEM' }) }));
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    await requestCertificateTrust(request());
    expect(shown(0).message).toContain('new certificate');
    expect(shown(0).detail).toContain('CHANGED');
    expect(shown(0).detail).toContain(`Currently trusted (imap.office.lan:993):\n${FP}`);
    expect((await getAccountSecrets('acct-a'))?.certificates?.imap?.sha256).toBe(FP);
    await requestCertificateTrust(request());
    expect((await getAccountSecrets('acct-a'))?.certificates?.imap).toMatchObject({ sha256: OTHER_FP, pem: 'NEW-PEM' });
  });

  // Review item 4. Breaks: a certificate trusted for the account's OLD server
  // (or port) is silently replaced by approving one for another server.
  it('says which certificate it replaces when the account trusts one for another host or port', async () => {
    await setAccountCertificatePin('acct-a', 'imap', PIN({ host: 'old.office.lan', port: 143 }));
    await requestCertificateTrust(request());
    expect(shown().detail).toContain('already trusts a certificate for old.office.lan:143');
    expect(shown().detail).toContain('REPLACES');
    expect(shown().message).toContain('new certificate');
    expect((await getAccountSecrets('acct-a'))?.certificates?.imap).toMatchObject({ host: 'imap.office.lan', port: 993 });
  });

  // Breaks: a pin for the OTHER transport is called a replacement (it is not:
  // one pin per transport).
  it('does not call a first certificate for a transport a replacement', async () => {
    await setAccountCertificatePin('acct-a', 'smtp', PIN({ host: 'smtp.office.lan', port: 465 }));
    await requestCertificateTrust(request());
    expect(shown().detail).not.toContain('REPLACES');
    expect(shown().detail).not.toContain('CHANGED');
  });

  // Breaks: once a server moves to a publicly trusted certificate, the old pin
  // blocks it forever (no way back to normal checks), or is dropped silently.
  it('offers to stop using the pin when the server now presents a system-trusted certificate', async () => {
    await setAccountCertificatePin('acct-a', 'imap', PIN());
    inspect.mockResolvedValue(inspection({ leaf: leaf({ sha256: OTHER_FP }), systemTrusted: true, systemError: null }));
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    await expect(requestCertificateTrust(request())).resolves.toMatchObject({ outcome: 'refused' });
    expect(shown(0).buttons).toEqual(['Stop using the approved certificate', 'Cancel']);
    expect((await getAccountSecrets('acct-a'))?.certificates?.imap).toBeDefined();
    await expect(requestCertificateTrust(request())).resolves.toEqual({ outcome: 'retry' });
    expect((await getAccountSecrets('acct-a'))?.certificates).toBeUndefined();
  });

  // Breaks: a refusal for a certificate the server no longer presents asks a
  // pointless question.
  it('retries without asking when the server now presents a system-trusted certificate and there is no pin', async () => {
    inspect.mockResolvedValueOnce(inspection({ systemTrusted: true, systemError: null }));
    await expect(requestCertificateTrust(request())).resolves.toEqual({ outcome: 'retry' });
    expect(showMessageBox).not.toHaveBeenCalled();
  });
});

describe('applyCertificatePin — what a connection dials with', () => {
  const config = { host: 'IMAP.office.lan.', port: 993, username: 'me@office.lan', authMethod: 'password' };
  const approve = () => setAccountCertificatePin('acct-a', 'imap', PIN());

  // Breaks: an approved server cannot be reached (no pin on the config), or
  // matching is case/root-dot sensitive and a pin is silently missed.
  it('puts the stored pin on a password config for the same host and port', async () => {
    await approve();
    await expect(applyCertificatePin(config, 'imap', ['acct-a'])).resolves.toEqual({ ...config, certificatePin: { sha256: FP, pem: leaf().pem } });
  });

  // THE boundary. Breaks: a compromised window supplies its own pin with the
  // config and main dials the saved password to the attacker's certificate.
  it('replaces a pin the config arrived with, by the stored one or by none', async () => {
    const forged = { ...config, certificatePin: { sha256: OTHER_FP, pem: 'ATTACKER' } };
    await expect(applyCertificatePin(forged, 'imap', ['acct-a'])).resolves.toEqual(config);
    await approve();
    await expect(applyCertificatePin(forged, 'imap', ['acct-a'])).resolves.toEqual({ ...config, certificatePin: { sha256: FP, pem: leaf().pem } });
  });

  // Breaks: an OAuth connection is narrowed (or redirected) by a pin.
  it('never pins OAuth', async () => {
    await approve();
    await expect(applyCertificatePin({ ...config, authMethod: 'oauth2', certificatePin: { sha256: FP, pem: 'x' } }, 'imap', ['acct-a'])).resolves.toEqual({ ...config, authMethod: 'oauth2' });
  });

  // Multi-account (decided: pins are per account + transport + host + port).
  it('applies only to the account, transport, host and port it was approved for', async () => {
    await approve();
    await expect(applyCertificatePin(config, 'imap', ['acct-b'])).resolves.toEqual(config);
    await expect(applyCertificatePin(config, 'smtp', ['acct-a'])).resolves.toEqual(config);
    await expect(applyCertificatePin({ ...config, port: 143 }, 'imap', ['acct-a'])).resolves.toEqual({ ...config, port: 143 });
    await expect(applyCertificatePin({ ...config, host: 'mail.office.lan' }, 'imap', ['acct-a'])).resolves.toEqual({ ...config, host: 'mail.office.lan' });
  });

  // Breaks: a pin stored under a legacy id of the same account is missed.
  it('finds a pin under any of the account\'s ids', async () => {
    await setAccountCertificatePin('acct-legacy', 'imap', PIN());
    await expect(findCertificatePin(['acct-a', 'acct-legacy'], 'imap', 'imap.office.lan', 993)).resolves.toMatchObject({ sha256: FP });
  });

  // Breaks: a damaged stored pin is treated as a valid pin.
  it('ignores a stored pin that is not a well-formed fingerprint and certificate', async () => {
    await setAccountCertificatePin('acct-a', 'imap', PIN({ sha256: 'nope' }));
    await expect(applyCertificatePin(config, 'imap', ['acct-a'])).resolves.toEqual(config);
  });

  // THE unreadable-store rule. Breaks: an unreadable vault yields "trusted" —
  // or a throw that breaks the connect instead of normal verification.
  it('dials with no pin (normal verification) when the vault cannot be read', async () => {
    await approve();
    dbState.fail.add('blob-read');
    await expect(applyCertificatePin(config, 'imap', ['acct-a'])).resolves.toEqual(config);
    await expect(findCertificatePin(['acct-a'], 'imap', 'imap.office.lan', 993)).rejects.toThrow();
  });

  it('finds nothing for an empty host', async () => {
    await expect(findCertificatePin(['acct-a'], 'imap', '', 993)).resolves.toBeNull();
  });
});

// The account's own server is imap.office.lan:993, approved and in use; the user
// tries port 1993, whose certificate is another one. What breaks: a try that
// leads nowhere costs the account the approval its working settings need, and it
// is refused at the next start.
describe('a certificate approved for changed settings', () => {
  const OWN: IMAPConfig = { host: 'imap.office.lan', port: 993, secure: true, username: 'me@office.lan', password: PASSWORD, authMethod: 'password' };
  const NEW = { port: 1993 };
  const stored = async () => (await getAccountSecrets('acct-a'))?.certificates?.imap;
  const pinnedFor = async (port: number) => (await applyCertificatePin({ ...OWN, port }, 'imap', ['acct-a'])).certificatePin?.sha256;
  beforeEach(async () => {
    await setAccountCertificatePin('acct-a', 'imap', PIN());
    inspect.mockImplementation(async () => inspection({ leaf: leaf({ sha256: OTHER_FP, pem: 'NEW-PEM' }) }));
  });

  // Breaks: while the new settings are tried, a reconnect with the ones in use is refused.
  it('stands beside the one in use until the settings have worked, each for its own server only', async () => {
    let during: Array<string | undefined> = [];
    armCertificateReview('acct-a', 'imap');
    const attempt = vi.fn().mockResolvedValueOnce(REFUSED)
      .mockImplementationOnce(async () => { during = [await pinnedFor(993), await pinnedFor(1993), await pinnedFor(143)]; return { success: true }; });
    await withCertificateApproval(attempt, () => request(NEW));
    expect(during).toEqual([FP, OTHER_FP, undefined]);
    // It worked: the server the account has left is not trusted any longer.
    expect(await stored()).toMatchObject({ port: 1993, sha256: OTHER_FP });
    expect([await pinnedFor(993), await pinnedFor(1993)]).toEqual([undefined, OTHER_FP]);
  });

  it('gives way again when they do not work and the account keeps its own settings', async () => {
    await armedRefusedConnect(NEW, { success: false, error: 'x', code: 'CONNECTION_REFUSED', settingsKept: true });
    expect(await stored()).toEqual(PIN());
  });

  // Breaks: a failure that says nothing about the settings (the network, just
  // then) drops one of the two, and it is the one the account goes on with.
  it('stays beside it when nothing is decided, until a connect works', async () => {
    await armedRefusedConnect(NEW, { success: false, error: 'x', code: 'NETWORK_TIMEOUT' });
    expect([await pinnedFor(993), await pinnedFor(1993)]).toEqual([FP, OTHER_FP]);
    // The account window shows the one the account has connected with, and the
    // next question names that one as the one to be replaced.
    await expect(listAccountCertificates('acct-a')).resolves.toMatchObject({ imap: { port: 993, sha256: FP } });
    showMessageBox.mockClear();
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    await requestCertificateTrust(request({ port: 2993 }));
    expect(shown().detail).toContain('already trusts a certificate for imap.office.lan:993');
    // An automatic connect with the account's own settings works: they are what it uses.
    await withCertificateApproval(async () => ({ success: true }), () => request());
    expect(await stored()).toEqual(PIN());
  });

  // Breaks: "Add account" for a mailbox that is there already tests another
  // port, the user keeps the connection they have, and it is refused from then on.
  it('replaces nothing by a test alone, whatever its answer', async () => {
    armCertificateReview('acct-a', 'imap');
    const attempt = vi.fn().mockResolvedValueOnce(REFUSED).mockResolvedValue({ success: true });
    await withCertificateApproval(attempt, () => request(NEW), { probe: true });
    await withCertificateApproval(attempt, () => request(NEW), { probe: true });
    expect([await pinnedFor(993), await pinnedFor(1993)]).toEqual([FP, OTHER_FP]);
  });

  // Breaks: the app's own reconnect works while the question is open, and takes
  // away the certificate the user is just approving.
  it('is not decided by another connect while the user is asked', async () => {
    armCertificateReview('acct-a', 'imap');
    const attempt = vi.fn().mockResolvedValueOnce(REFUSED).mockImplementationOnce(async () => {
      await withCertificateApproval(async () => ({ success: true }), () => request());
      return { success: true };
    });
    await withCertificateApproval(attempt, () => request(NEW));
    expect(await stored()).toMatchObject({ port: 1993, sha256: OTHER_FP });
  });

  // Breaks: a vault that cannot be written turns a connect that worked into a
  // failure, or loses one of the two; or the reason names the server.
  it('leaves both when the choice cannot be saved, and says so in the log only', async () => {
    armCertificateReview('acct-a', 'imap');
    const attempt = vi.fn().mockResolvedValueOnce(REFUSED).mockImplementationOnce(async () => { dbState.failBlobWrite = true; return { success: true }; });
    await expect(withCertificateApproval(attempt, () => request(NEW))).resolves.toEqual({ success: true });
    dbState.failBlobWrite = false;
    expect([await pinnedFor(993), await pinnedFor(1993)]).toEqual([FP, OTHER_FP]);
    expect(logs.containing('could not be dropped')).toHaveLength(1);
    expect(logs.containing('office.lan')).toEqual([]);
  });
});

describe('the account settings view of approved certificates', () => {
  // Breaks: the settings show the wrong certificate, or hand the PEM to the window.
  it('lists each transport\'s pin without the certificate itself', async () => {
    await setAccountCertificatePin('acct-a', 'imap', PIN({ approvedAt: START }));
    await expect(listAccountCertificates('acct-a')).resolves.toEqual({
      imap: { host: 'imap.office.lan', port: 993, sha256: FP, approvedAt: START, subject: 'CN=imap.office.lan', issuer: 'CN=imap.office.lan', validTo: 'b' },
    });
    await expect(listAccountCertificates('acct-none')).resolves.toEqual({});
  });

  // Breaks: Remove leaves the certificate trusted, or the next automatic
  // reconnect asks to trust it again.
  it('removes a pin; automatic connects then refuse without a question', async () => {
    await setAccountCertificatePin('acct-a', 'imap', PIN());
    await expect(removeAccountCertificate('acct-a', 'imap')).resolves.toBe(true);
    expect((await getAccountSecrets('acct-a'))?.certificates).toBeUndefined();
    await expect(withCertificateApproval(async () => REFUSED, () => request())).resolves.toEqual(REFUSED);
    expect(showMessageBox).not.toHaveBeenCalled();
    await expect(removeAccountCertificate('acct-x', 'smtp')).resolves.toBe(false);
  });

  // Breaks: a removal the vault could not write is reported as done.
  it('reports a removal it could not write', async () => {
    await setAccountCertificatePin('acct-a', 'imap', PIN());
    dbState.failBlobWrite = true;
    await expect(removeAccountCertificate('acct-a', 'imap')).rejects.toThrow();
  });
});

describe('logging', () => {
  // Breaks: the saved password, a fingerprint, the certificate or the server's
  // host reaches app.log (which users attach to bug reports) on any path.
  it('never logs the password, fingerprint, certificate text or host — on any path', async () => {
    h.registry = [{ id: 'acct-a', email: 'me@office.lan' }];
    await setAccountSecrets('acct-a', { imap: { password: PASSWORD, host: 'imap.office.lan' } });
    await armedRefusedConnect();                                               // approved
    await applyCertificatePin({ host: 'imap.office.lan', port: 993, authMethod: 'password', password: PASSWORD } as never, 'imap', ['acct-a']);
    inspect.mockResolvedValueOnce(inspection({ leaf: leaf({ sha256: OTHER_FP }) }));
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    await armedRefusedConnect();                                               // declined (changed)
    inspect.mockResolvedValueOnce(inspection({ leaf: leaf({ notAfter: START - 1 }) }));
    await requestCertificateTrust(request({ port: 995 }));                     // expired
    inspect.mockRejectedValueOnce(new Error(`connect ECONNREFUSED imap.office.lan ${PASSWORD}`));
    await requestCertificateTrust(request({ port: 996 }));                     // unavailable
    armCertificateReview('acct-a', 'imap');                                    // too soon
    dbState.fail.add('blob-read');
    await applyCertificatePin({ host: 'imap.office.lan', port: 993, authMethod: 'password', password: PASSWORD } as never, 'imap', ['acct-a']);
    await requestCertificateTrust(request({ port: 997 }));                     // unreadable
    dbState.fail.delete('blob-read');
    await removeAccountCertificate('acct-a', 'imap');                          // removed

    expect(logs.lines.length).toBeGreaterThan(4);
    for (const secret of [PASSWORD, FP, OTHER_FP, 'LEAF', 'imap.office.lan', 'me@office.lan', 'CN=']) {
      expect(logs.containing(secret)).toEqual([]);
    }
  });
});

describe('trustDialogOptions', () => {
  // Breaks: Trust becomes the default button (Enter approves blindly).
  it('makes Cancel the default and the escape answer', () => {
    const options = trustDialogOptions(request(), leaf(), null);
    expect(options.buttons?.[options.defaultId!]).toBe('Cancel');
    expect(options.buttons?.[options.cancelId!]).toBe('Cancel');
  });
});
