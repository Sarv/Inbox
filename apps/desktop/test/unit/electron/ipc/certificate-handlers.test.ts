import { beforeEach, describe, expect, it, vi } from 'vitest';

// The window's only handle on approved certificates (CASA 4.1.2): see,
// remove, and arm the question for a connect the user started — never approve.
// What breaks if this file fails: a removal does not take effect until the next
// network blip (live connections keep the removed certificate), a malformed
// request reaches the vault or the arm, or a vault error reaches the window as
// raw text (which can quote stored data).

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  list: vi.fn(),
  remove: vi.fn(),
  arm: vi.fn(),
  engine: { disconnect: vi.fn(async () => {}) },
  smtpFor: { disconnect: vi.fn(async () => {}) },
  smtpActive: { disconnect: vi.fn(async () => {}) },
  current: 'acct-a',
}));

vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) } }));
vi.mock('@sarvinbox/core', async () => ({
  ...(await import('../../../helpers/core-log-helpers')),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../../electron/services/certificate-trust', () => ({
  listAccountCertificates: h.list,
  removeAccountCertificate: h.remove,
  armCertificateReview: h.arm,
}));
vi.mock('../../../../electron/shared', () => ({
  getSyncEngineFor: () => h.engine,
  getSmtpClientFor: () => h.smtpFor,
  getSmtpClient: () => h.smtpActive,
  getCurrentAccountId: () => h.current,
}));

import { registerCertificateHandlers } from '../../../../electron/ipc/certificate-handlers';

beforeEach(() => {
  h.handlers.clear();
  for (const fn of [h.list, h.remove, h.arm, h.engine.disconnect, h.smtpFor.disconnect, h.smtpActive.disconnect]) fn.mockReset();
  h.list.mockResolvedValue({ imap: { host: 'imap.office.lan', port: 993, sha256: 'AB' } });
  h.remove.mockResolvedValue(true);
  h.current = 'acct-a';
  registerCertificateHandlers();
});
const call = (name: string, ...args: unknown[]) => h.handlers.get(name)!({}, ...args);

describe('certificates:list', () => {
  it('answers the account\'s approved certificates', async () => {
    await expect(call('certificates:list', 'acct-a')).resolves.toEqual({ success: true, data: { imap: { host: 'imap.office.lan', port: 993, sha256: 'AB' } } });
  });

  // Breaks: a vault error's text (which can quote stored data) reaches the window.
  it('answers a fixed message when the vault cannot be read, and refuses a missing id', async () => {
    h.list.mockRejectedValueOnce(new Error('decrypt failed for {"imap":{"password":"x"}}'));
    await expect(call('certificates:list', 'acct-a')).resolves.toEqual({ success: false, error: 'Approved certificates could not be read. Try again in a moment.' });
    await expect(call('certificates:list', '')).resolves.toMatchObject({ success: false });
    await expect(call('certificates:list', { evil: true })).resolves.toMatchObject({ success: false });
    expect(h.list).toHaveBeenCalledTimes(1);
  });
});

describe('certificates:remove', () => {
  // Breaks: connections opened under the removed certificate live on.
  it('closes the account\'s IMAP connection after removing its certificate', async () => {
    await expect(call('certificates:remove', 'acct-a', 'imap')).resolves.toEqual({ success: true, data: { removed: true } });
    expect(h.remove).toHaveBeenCalledWith('acct-a', 'imap');
    expect(h.engine.disconnect).toHaveBeenCalledOnce();
    expect(h.smtpFor.disconnect).not.toHaveBeenCalled();
  });

  it('closes the account\'s sending connections — its own, and the shared one when it is the active account', async () => {
    await call('certificates:remove', 'acct-a', 'smtp');
    expect(h.smtpFor.disconnect).toHaveBeenCalledOnce();
    expect(h.smtpActive.disconnect).toHaveBeenCalledOnce();
    h.current = 'acct-other';
    await call('certificates:remove', 'acct-a', 'smtp');
    expect(h.smtpActive.disconnect).toHaveBeenCalledOnce();
  });

  // Breaks: nothing removed still tears down a working connection; a failing
  // teardown turns a done removal into an error.
  it('closes nothing when there was nothing to remove, and survives a failing teardown', async () => {
    h.remove.mockResolvedValueOnce(false);
    await expect(call('certificates:remove', 'acct-a', 'imap')).resolves.toEqual({ success: true, data: { removed: false } });
    expect(h.engine.disconnect).not.toHaveBeenCalled();
    h.engine.disconnect.mockRejectedValueOnce(new Error('socket gone'));
    await expect(call('certificates:remove', 'acct-a', 'imap')).resolves.toEqual({ success: true, data: { removed: true } });
  });

  // Breaks: a malformed kind reaches the vault, or a vault error's text the window.
  it('refuses a bad kind or id, and answers a fixed message on a vault error', async () => {
    await expect(call('certificates:remove', 'acct-a', 'pop3')).resolves.toMatchObject({ success: false });
    await expect(call('certificates:remove', 'x'.repeat(600), 'imap')).resolves.toMatchObject({ success: false });
    expect(h.remove).not.toHaveBeenCalled();
    h.remove.mockRejectedValueOnce(new Error('vault locked'));
    await expect(call('certificates:remove', 'acct-a', 'imap')).resolves.toEqual({ success: false, error: 'The approved certificate could not be removed. Try again in a moment.' });
  });
});

describe('certificates:review', () => {
  // Breaks: a form's Reconnect / Verify can never ask about a self-signed
  // server, or the window learns nothing when the arm was refused.
  it('arms the question for that account and transport, and says whether it did', async () => {
    h.arm.mockReturnValueOnce('armed').mockReturnValueOnce('too-soon');
    await expect(call('certificates:review', 'acct-a', 'smtp')).resolves.toEqual({ success: true, data: { armed: true } });
    await expect(call('certificates:review', 'acct-a', 'smtp')).resolves.toEqual({ success: true, data: { armed: false } });
    expect(h.arm).toHaveBeenCalledWith('acct-a', 'smtp');
  });

  // Breaks: a malformed request arms something (every account, a bogus kind).
  it('refuses a missing id or a bad kind without arming anything', async () => {
    await expect(call('certificates:review', undefined, 'imap')).resolves.toMatchObject({ success: false });
    await expect(call('certificates:review', 'acct-a', 'pop3')).resolves.toMatchObject({ success: false });
    await expect(call('certificates:review', 'acct-a')).resolves.toMatchObject({ success: false });
    expect(h.arm).not.toHaveBeenCalled();
  });
});
