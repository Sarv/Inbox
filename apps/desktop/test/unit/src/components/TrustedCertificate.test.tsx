// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TrustedCertificate } from '../../../../src/components/TrustedCertificate';
import { cleanup, fire, render, settle, type Mounted } from '../../../helpers/render';

// CASA 4.1.2 — the account settings' view of an approved certificate. What
// breaks if this file fails: the user cannot see WHICH certificate an account
// trusts (the assessor's "identify the specific permitted certificates"), or
// cannot stop trusting it; or a certificate approved for another server or
// port is shown as this one's.

const FP = Array.from({ length: 32 }, (_, i) => (i + 16).toString(16).toUpperCase()).join(':');
const APPROVED = { host: 'imap.office.lan', port: 993, sha256: FP, approvedAt: Date.parse('2026-11-28T10:00:00Z'), subject: 'CN=imap.office.lan', issuer: 'CN=imap.office.lan', validTo: 'Nov  1 00:00:00 2027 GMT' };

const list = vi.fn();
const remove = vi.fn();
let view: Mounted;
const text = () => view.container.textContent ?? '';
const button = (label: string) => view.all('button').find((b) => b.textContent?.includes(label)) ?? null;

beforeEach(() => {
  list.mockReset().mockResolvedValue({ success: true, data: { imap: APPROVED } });
  remove.mockReset().mockResolvedValue({ success: true, data: { removed: true } });
  (window as unknown as { electronAPI: unknown }).electronAPI = { certificates: { list, remove } };
});
afterEach(() => cleanup());

describe('TrustedCertificate', () => {
  // Breaks: the fingerprint, server or approval date is not shown, so the user
  // cannot compare it with what their administrator gave them.
  it('shows the approved certificate: server, approval date, validity and full SHA-256', async () => {
    view = render(<TrustedCertificate accountId="acct-a" kind="imap" host="imap.office.lan" port={993} />);
    await settle();
    expect(list).toHaveBeenCalledWith('acct-a');
    expect(text()).toContain('Trusted certificate');
    expect(text()).toContain('imap.office.lan:993');
    expect(text()).toContain('valid until Nov  1 00:00:00 2027 GMT');
    expect(text()).toContain(new Date(APPROVED.approvedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }));
    expect(text().replace(/\s/g, '')).toContain(FP);
    expect(view.find('[aria-label^="SHA-256 fingerprint"]')?.getAttribute('aria-label')).toBe(`SHA-256 fingerprint ${FP}`);
  });

  // Breaks: Remove does nothing, or the row keeps claiming the certificate is trusted.
  it('removes it and says the next reconnect will ask', async () => {
    view = render(<TrustedCertificate accountId="acct-a" kind="imap" host="imap.office.lan" port={993} />);
    await settle();
    fire(button('Remove')!, 'click');
    await settle();
    expect(remove).toHaveBeenCalledWith('acct-a', 'imap');
    expect(text()).not.toContain('Trusted certificate');
    expect(text()).toContain('will ask about this server');
  });

  // Breaks: a failed removal is silent and the user believes it is gone.
  it('says so when the removal fails, and keeps showing the certificate', async () => {
    remove.mockResolvedValueOnce({ success: false, error: 'The approved certificate could not be removed. Try again in a moment.' });
    view = render(<TrustedCertificate accountId="acct-a" kind="imap" />);
    await settle();
    fire(button('Remove')!, 'click');
    await settle();
    expect(text()).toContain('could not be removed');
    expect(text()).toContain('Trusted certificate');
  });

  // Breaks: a pin for the account's OLD server (or another port), or for the
  // other transport, is presented as this server's.
  it('shows nothing for another host, port or transport, or with no certificate', async () => {
    for (const props of [{ host: 'mail.other.lan', port: 993 }, { host: 'IMAP.office.lan.', port: 143 }]) {
      view = render(<TrustedCertificate accountId="acct-a" kind="imap" {...props} />);
      await settle();
      expect(text()).toBe('');
      cleanup();
    }
    view = render(<TrustedCertificate accountId="acct-a" kind="smtp" />);
    await settle();
    expect(text()).toBe('');
    cleanup();
    view = render(<TrustedCertificate accountId="acct-a" kind="imap" host="IMAP.office.lan." port={993} />);
    await settle();
    expect(text()).toContain('Trusted certificate');
  });

  // Breaks: an unreadable vault or a missing account crashes the settings popup.
  it('shows nothing when the list fails or there is no account', async () => {
    list.mockRejectedValueOnce(new Error('ipc down'));
    view = render(<TrustedCertificate accountId="acct-a" kind="imap" />);
    await settle();
    expect(text()).toBe('');
    cleanup();
    view = render(<TrustedCertificate accountId={null} kind="imap" />);
    await settle();
    expect(text()).toBe('');
    expect(list).toHaveBeenCalledTimes(1);
  });
});
