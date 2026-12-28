// @vitest-environment happy-dom
import { assessEmailSecurity as libraryAssess } from '@sarv-in/mailguard/security';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setActiveCacheAccount } from '../../../../src/utils/account-scoped-cache';
import { clearSecurityAssessments, LEVEL_RANK, type SecurityLevel } from '../../../../src/utils/email-security';
import { reloadLinkRules } from '../../../../src/utils/security-rules';
import { resetTrustedSenders } from '../../../../src/utils/trusted-senders';
import { useEmailSecurity } from '../../../../src/utils/use-email-security';
import { cleanup, render, settle } from '../../../helpers/render';

/**
 * The one hook the shield, the phishing banner and the Unsubscribe button all
 * read the level from.
 *
 * What breaks if this goes red: those three disagree about the same message —
 * a red banner under a green shield, or an Unsubscribe button offered on mail
 * the banner calls dangerous — or a link the reader trusted keeps being flagged
 * because the assessment never re-ran when the rules arrived.
 */

// The library's decision, watched (and otherwise real): how often it runs is
// what the "one verdict per message" block below is about.
vi.mock('@sarv-in/mailguard/security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sarv-in/mailguard/security')>();
  return { ...actual, assessEmailSecurity: vi.fn(actual.assessEmailSecurity) };
});
const decisions = vi.mocked(libraryAssess);

const auth = (verdict: string) => JSON.stringify({ spf: verdict, dkim: verdict, dmarc: verdict, overall: verdict });
const DECEPTIVE = '<a href="https://producthunt.com/x">swat.io</a>';

const listLinkRules = vi.fn(async () => ({
  success: true,
  data: [{ id: 1, senderDomain: 'producthunt.com', shownDomain: 'swat.io', actualDomain: 'producthunt.com', verdict: 'trust', createdAt: 0 }],
}));
// Account B trusts the bank's alerts address; account A (the active one) does not.
const listTrustedSenders = vi.fn(async (accountId?: string) => ({
  success: true,
  data: accountId === 'acct-b' ? [{ email: 'alerts@unlisted-bank.example', createdAt: 1 }] : [],
}));
vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: { security: { listLinkRules }, spam: { listTrustedSenders } } }));

const Probe = (props: Parameters<typeof useEmailSecurity>[0]) => {
  const { level } = useEmailSecurity(props);
  return <span data-level={level} />;
};

const levelOf = (view: ReturnType<typeof render>) => view.find('[data-level]')?.dataset.level as SecurityLevel;

describe('useEmailSecurity', () => {
  // Breaks: the shield keeps the amber warning of a mail the user marked Not spam.
  it('follows the user’s Not spam', async () => {
    const filed = { fromAddress: 'news@shop.example', authStatus: auth('pass'), html: '<p>hi</p>', bodyLoaded: true, spamScore: 6, spamReasons: '[]' };
    const view = render(<Probe {...filed} />);
    expect(levelOf(view)).toBe('caution');
    view.rerender(<Probe {...filed} spamUserVerdict="ham" />);
    expect(levelOf(view)).toBe('verified');
    await settle();
    view.unmount();
  });

  // Failed authentication is danger no matter what else the message says.
  it('reports danger for mail whose authentication failed', async () => {
    const view = render(<Probe fromAddress="billing@bank.example" authStatus={auth('fail')} html="<p>hi</p>" bodyLoaded />);
    expect(levelOf(view)).toBe('danger');
    await settle();
    view.unmount();
  });

  // The reader's "I trust this link" must clear the flag once the rules load,
  // not only on the next message opened.
  it('re-assesses when the reader’s link rules arrive', async () => {
    listLinkRules.mockClear();
    // The rules cache survives between tests and sessions. Start with no trust,
    // then deliver the trusted rule while the same message stays mounted.
    listLinkRules.mockResolvedValueOnce({ success: true, data: [] });
    await reloadLinkRules();
    const view = render(
      <Probe fromAddress="hello@producthunt.com" authStatus={auth('pass')} html={DECEPTIVE} bodyLoaded />,
    );
    expect(LEVEL_RANK[levelOf(view)]).toBeGreaterThanOrEqual(LEVEL_RANK.caution);

    await act(async () => { await reloadLinkRules(); });
    expect(listLinkRules).toHaveBeenCalledTimes(2);
    expect(LEVEL_RANK[levelOf(view)]).toBeLessThan(LEVEL_RANK.caution);
    view.unmount();
  });

  // Multi-account (All Inboxes): the shield took "trusted" from the ACTIVE
  // account's list, while the remote-image decision and "Trust this sender"
  // use the message's own account — so the same message was trusted in one
  // place and flagged in the other, and a banner never cleared after a trust.
  it("takes the sender's trust from the message's own account", async () => {
    setActiveCacheAccount('acct-a');
    const reasons = JSON.stringify([{ id: 'brand-impersonation', points: 3, detail: 'borrows the Axis Bank name' }]);
    const message = {
      fromName: 'Axis Bank Alerts', fromAddress: 'alerts@unlisted-bank.example', authStatus: auth('pass'),
      spamScore: 5, spamReasons: reasons, html: '<p>AutoPay activated</p>', bodyLoaded: true,
    };
    const inB = render(<Probe {...message} accountId="acct-b" />);
    const inActive = render(<Probe {...message} />);
    await settle();

    expect(listTrustedSenders).toHaveBeenCalledWith('acct-b');
    const levelIn = (view: ReturnType<typeof render>) =>
      (view.container.querySelector('[data-level]') as HTMLElement | null)?.dataset.level as SecurityLevel;
    expect(levelIn(inActive)).toBe('danger'); // A never trusted them
    expect(LEVEL_RANK[levelIn(inB)]).toBeLessThan(LEVEL_RANK.caution); // B did
    inB.unmount();
    inActive.unmount();
    resetTrustedSenders();
    setActiveCacheAccount(null);
  });
});

describe('useEmailSecurity — one verdict per message', () => {
  beforeEach(async () => {
    // Rules settled first: a rule set that arrives mid-test is a real change
    // and is rightly decided again, which is not what these count.
    await reloadLinkRules();
    clearSecurityAssessments();
    decisions.mockClear();
  });
  // A failed assertion must not leave a probe mounted to be counted by the next test.
  afterEach(cleanup);

  const message = {
    emailId: 'm1', fromAddress: 'hello@acme.example', authStatus: auth('pass'),
    html: '<p><a href="https://acme.example/x">Invoice</a></p>', bodyLoaded: true,
  };

  // Breaks: a chat bubble that remounts — the view regroups its sender runs as
  // bodies arrive, and remounts whole on a theme change — parses its message's
  // body again. That was 5.4 of the ~50 seconds a long reply chain froze for.
  it('decides a message once across re-renders and remounts', async () => {
    const first = render(<Probe {...message} />);
    first.rerender(<Probe {...message} />);
    first.unmount();
    const again = render(<Probe {...message} />);
    await settle();

    expect(decisions).toHaveBeenCalledTimes(1);
    expect(levelOf(again)).toBe('verified');
    again.unmount();
  });

  // Breaks: the shield keeps "still checking" (or worse, a clean level) after
  // the body it never saw lands.
  it('decides again when the message’s body arrives', async () => {
    const pending = { ...message, html: null, bodyLoaded: false };
    const view = render(<Probe {...pending} />);
    view.rerender(<Probe {...message} html={'<a href="https://evil.example/x">paypal.com</a>'} />);
    await settle();

    expect(decisions).toHaveBeenCalledTimes(2);
    expect(levelOf(view)).toBe('caution');
    view.unmount();
  });

  // Breaks: the shield (which passes the sender's brand standing) and the
  // warning banner (which does not) evict each other's verdict, so both parse
  // the body on every render.
  it('lets the shield and the banner each keep their verdict', async () => {
    const shield = render(<Probe {...message} bimi={null} />);
    const banner = render(<Probe {...message} />);
    for (let i = 0; i < 3; i += 1) {
      shield.rerender(<Probe {...message} bimi={null} />);
      banner.rerender(<Probe {...message} />);
    }
    await settle();

    expect(decisions).toHaveBeenCalledTimes(2);
    shield.unmount();
    banner.unmount();
  });

  // The fallback for a caller with no stored message: decided per component,
  // exactly as before — nothing shared that could belong to another message.
  it('decides per component when no message id is given', async () => {
    const { emailId: _none, ...anonymous } = message;
    const one = render(<Probe {...anonymous} />);
    const two = render(<Probe {...anonymous} />);
    await settle();

    expect(decisions).toHaveBeenCalledTimes(2);
    one.unmount();
    two.unmount();
  });
});
