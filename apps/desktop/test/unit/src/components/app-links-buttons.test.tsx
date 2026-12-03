// @vitest-environment happy-dom
import { isAppLink } from '@sarvinbox/core/app-links';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppSidebar } from '../../../../src/components/AppSidebar';
import { GmailPrivacyNotice } from '../../../../src/components/GmailPrivacyNotice';
import { RemovalAccessNote, RevokeFailedNotice } from '../../../../src/components/settings/AccountRemovalNotes';
import { cleanup, fire, render } from '../../../helpers/render';

/**
 * The app's own link buttons and main's external-link gate agree on what the
 * app wrote. What breaks if this file fails: a button's address drifts off the
 * app-links allowlist, so clicking the Sarv logo, the privacy policy or a
 * Microsoft/Google page in the remove dialog shows the "untrusted link"
 * warning — which teaches users to click through it.
 */

const openExternal = vi.fn(async (_url: string) => ({ success: true }));

beforeEach(() => {
  openExternal.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = { app: { openExternal } };
});
afterEach(cleanup);

const opened = () => openExternal.mock.calls.map(([url]) => url);

describe('app link buttons', () => {
  it('the Sarv logo opens an app link', () => {
    const view = render(<AppSidebar activeSection="mail" onSectionChange={() => {}} />);
    fire(view.find('img[alt="Sarv.com"]')!.closest('button'), 'click');
    expect(opened()).toEqual(['https://sarv.com']);
    expect(opened().every(isAppLink)).toBe(true);
  });

  it('the privacy policy opens an app link', () => {
    const view = render(<GmailPrivacyNotice />);
    fire(view.all('button').find((b) => b.textContent?.includes('Privacy policy'))!, 'click');
    expect(opened()).toEqual(['https://inbox.sarv.com/privacy-policy.html']);
    expect(opened().every(isAppLink)).toBe(true);
  });

  it("the remove dialog's Microsoft and Google pages open app links", () => {
    const microsoft = render(<RemovalAccessNote oauthProvider="microsoft" />);
    for (const button of microsoft.all('button')) fire(button, 'click');
    microsoft.unmount();
    const google = render(<RevokeFailedNotice email="me@example.com" provider="gmail" onDismiss={() => {}} />);
    fire(google.all('button').find((b) => b.textContent?.includes('myaccount.google.com'))!, 'click');

    expect(opened()).toEqual([
      'https://account.live.com/consent/Manage',
      'https://myapps.microsoft.com',
      'https://myaccount.google.com/permissions',
    ]);
    expect(opened().every(isAppLink)).toBe(true);
  });
});
