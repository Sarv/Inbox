// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanup, render } from '../../../../helpers/render';

/**
 * "I trust this sender" on the warning banner.
 *
 * What this protects: the button is the user's one way to say "stop flagging
 * this sender". It must appear where trust would help (the name or the spam
 * score), store the address, clear the message through the view's own Not
 * spam, and make the banner go away. And it must NEVER be offered on a message
 * that failed authentication — that is what a forged copy of a trusted
 * address looks like, and one click must not wave it through.
 */

// A stateful stand-in for the main process: what was trusted is what is listed.
let stored: Array<{ email: string; createdAt: number }> = [];
const trustSender = vi.fn(async (address: string) => {
  stored = [{ email: address, createdAt: 1 }, ...stored];
  return { success: true };
});
const listTrustedSenders = vi.fn(async () => ({ success: true, data: stored }));

beforeEach(() => {
  (globalThis as unknown as { window: Window }).window.electronAPI = {
    spam: { trustSender, listTrustedSenders, untrustSender: vi.fn(), setUserVerdict: vi.fn() },
    security: { listLinkRules: async () => ({ success: true, data: [] }) },
  } as never;
});

afterEach(async () => {
  // Unmount before the environment is torn down; a mounted root left React work
  // queued that ran after `window` was gone ("window is not defined", CI red).
  cleanup();
  vi.clearAllMocks();
  stored = [];
  const { resetTrustedSenders } = await import('../../../../../src/utils/trusted-senders');
  resetTrustedSenders();
  document.body.innerHTML = '';
});

const { PhishingWarningBanner, clearAfterTrust } = await import('../../../../../src/components/email-detail/PhishingWarningBanner');
const { useEmailStore } = await import('../../../../../src/store/email-store');

const PASS = JSON.stringify({ spf: 'pass', dkim: 'pass', dmarc: 'pass', overall: 'pass' });
const FAIL = JSON.stringify({ spf: 'fail', dkim: 'fail', dmarc: 'fail', overall: 'fail' });
const REASONS = JSON.stringify([
  { id: 'brand-impersonation', points: 3, detail: 'borrows the Axis Bank name' },
  { id: 'in-reply-to-self', points: 2, detail: 'reply to itself' },
]);

const banner = (over: Record<string, unknown> = {}) => (
  <PhishingWarningBanner
    emailId="e1"
    fromName="Axis Bank Alerts"
    fromAddress="alerts@unlisted-bank.example"
    authStatus={PASS}
    spamScore={5}
    spamReasons={REASONS}
    html="<p>AutoPay activated</p>"
    onTrusted={vi.fn()}
    {...over}
  />
);
const trustButton = (m: ReturnType<typeof render>) =>
  m.all('button').find((b) => b.textContent?.includes('I trust this sender')) ?? null;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe('PhishingWarningBanner — I trust this sender', () => {
  // Regression: the reason it exists. Trusting stores the ADDRESS (not the
  // display name), clears the message through the view's own path, and the
  // banner disappears because the shield now honours the trust.
  it('trusts the address, clears the message, and the banner goes away', async () => {
    const onTrusted = vi.fn();
    const m = render(banner({ onTrusted }));
    await flush();
    expect(m.container.textContent).toContain('This message may not be from who it claims to be');

    await act(async () => { trustButton(m)!.click(); });
    await flush();

    expect(trustSender).toHaveBeenCalledWith('alerts@unlisted-bank.example', undefined);
    expect(onTrusted).toHaveBeenCalledTimes(1);
    expect(m.container.textContent).not.toContain('may not be from who it claims');
  });

  // Regression, the security edge: never a one-click bypass for a message
  // that failed authentication.
  it('is not offered on a message that failed authentication', async () => {
    const m = render(banner({ authStatus: FAIL, spamScore: 8 }));
    await flush();
    expect(m.container.textContent).toContain('may not be from who it claims');
    expect(trustButton(m)).toBeNull();
  });

  // Trust answers "who sent it". A warning that is only about a lying link
  // is not fixed by trusting the sender, so the button would mislead.
  it('is not offered when the warning is only about a link', async () => {
    const m = render(banner({
      fromName: 'Alice', fromAddress: 'alice@example.net', spamScore: 0, spamReasons: '[]',
      html: '<a href="https://evil.example/x">https://example.net</a>',
    }));
    await flush();
    expect(m.container.textContent).toContain('Be careful with this message');
    expect(trustButton(m)).toBeNull();
  });

  it('is not offered without the message or a way to clear it', async () => {
    const noId = render(banner({ emailId: undefined }));
    const noClear = render(banner({ onTrusted: undefined }));
    await flush();
    expect(trustButton(noId)).toBeNull();
    expect(trustButton(noClear)).toBeNull();
  });

  // A failed save must say so and leave the message alone — the user must not
  // believe a trust that was never stored.
  it('reports a failed save and does not clear the message', async () => {
    trustSender.mockImplementationOnce(async () => ({ success: false, error: 'db busy' }) as never);
    const onTrusted = vi.fn();
    const m = render(banner({ onTrusted }));
    await flush();

    await act(async () => { trustButton(m)!.click(); });
    await flush();

    expect(onTrusted).not.toHaveBeenCalled();
    expect(m.container.textContent).toContain('db busy');
  });
});

describe('PhishingWarningBanner — another account\'s message', () => {
  afterEach(async () => {
    const { setActiveCacheAccount } = await import('../../../../../src/utils/account-scoped-cache');
    setActiveCacheAccount(null);
  });

  // Multi-account (All Inboxes): the banner checked the ACTIVE account's
  // trusted senders while "Trust this sender" wrote to the message's own
  // account — so after the click the banner never cleared, and a sender
  // trusted only in the active account lifted the warning off another
  // account's mail. It reads and writes the message's account.
  it("checks and trusts in the message's own account, not the active one", async () => {
    const { setActiveCacheAccount } = await import('../../../../../src/utils/account-scoped-cache');
    setActiveCacheAccount('acct-a');
    const byAccount: Record<string, Array<{ email: string; createdAt: number }>> = {
      'acct-a': [{ email: 'alerts@unlisted-bank.example', createdAt: 1 }],
      'acct-b': [],
    };
    listTrustedSenders.mockImplementation((async (accountId?: string) => ({ success: true, data: byAccount[accountId ?? 'acct-a'] })) as never);
    trustSender.mockImplementation((async (address: string, accountId?: string) => {
      byAccount[accountId ?? 'acct-a'] = [{ email: address, createdAt: 2 }, ...byAccount[accountId ?? 'acct-a']];
      return { success: true };
    }) as never);

    const m = render(banner({ accountId: 'acct-b' }));
    await flush();
    // Trusted in A says nothing about B's mail: the warning stays.
    expect(m.container.textContent).toContain('may not be from who it claims');

    await act(async () => { trustButton(m)!.click(); });
    await flush();
    expect(trustSender).toHaveBeenCalledWith('alerts@unlisted-bank.example', 'acct-b');
    expect(m.container.textContent).not.toContain('may not be from who it claims');
    listTrustedSenders.mockReset();
    listTrustedSenders.mockImplementation(async () => ({ success: true, data: stored }));
    trustSender.mockReset();
    trustSender.mockImplementation(async (address: string) => {
      stored = [{ email: address, createdAt: 1 }, ...stored];
      return { success: true };
    });
  });
});

describe('clearAfterTrust', () => {
  // In the Spam folder the message must leave it through the view's own Not
  // spam (which updates the list); anywhere else it stays put and only loses
  // its spam verdict — moving an INBOX message "to INBOX" would be nonsense.
  it('uses the view\'s Not spam in Spam, and the verdict alone elsewhere', async () => {
    const handleNotSpam = vi.fn(async () => {});
    await clearAfterTrust({ isInSpam: true, handleNotSpam }, 'e1', 'acct');
    expect(handleNotSpam).toHaveBeenCalledTimes(1);
    expect(window.electronAPI.spam.setUserVerdict).not.toHaveBeenCalled();

    await clearAfterTrust({ isInSpam: false, handleNotSpam }, 'e2', 'acct');
    expect(window.electronAPI.spam.setUserVerdict).toHaveBeenCalledWith('e2', 'ham', 'acct');
    expect(handleNotSpam).toHaveBeenCalledTimes(1);
  });

  // THE regression (EXT-S10): the open mail keeps the spam tag that main has taken off, so its
  // pictures stay blocked until it is opened again.
  it('shows the tags the message has now, and none when the verdict was not saved', async () => {
    const applyPersistedTags = vi.spyOn(useEmailStore.getState(), 'applyPersistedTags').mockImplementation(() => {});
    const setUserVerdict = window.electronAPI.spam.setUserVerdict as ReturnType<typeof vi.fn>;
    const ctx = { isInSpam: false, handleNotSpam: vi.fn(async () => {}) };
    setUserVerdict.mockResolvedValueOnce({ success: true, data: { moved: false, tags: '|INBOX|read|' } });
    await clearAfterTrust(ctx, 'e2', 'acct');
    expect(applyPersistedTags.mock.calls).toEqual([['e2', '|INBOX|read|']]);
    setUserVerdict.mockResolvedValueOnce({ success: false, error: 'busy' });
    await clearAfterTrust(ctx, 'e2', 'acct');
    setUserVerdict.mockRejectedValueOnce(new Error('gone'));
    await clearAfterTrust(ctx, 'e2', 'acct');
    expect(applyPersistedTags).toHaveBeenCalledTimes(1);
    applyPersistedTags.mockRestore();
  });
});

describe('PhishingWarningBanner — what the headline says', () => {
  const blocked = async (over: Record<string, unknown>) => {
    const { reloadLinkRules } = await import('../../../../../src/utils/security-rules');
    (window.electronAPI.security as unknown as Record<string, unknown>).listLinkRules = async () => ({
      success: true, data: [{ id: 1, senderDomain: 'example.net', shownDomain: 'example.net', actualDomain: 'evil.example', verdict: 'block', createdAt: 1 }],
    });
    await reloadLinkRules();
    const m = render(banner({
      fromName: 'Alice', fromAddress: 'alice@example.net', spamScore: 0, spamReasons: '[]',
      html: '<a href="https://evil.example/x">https://example.net</a>', ...over,
    }));
    await flush();
    return m.container.textContent;
  };
  afterEach(async () => {
    const { reloadLinkRules } = await import('../../../../../src/utils/security-rules');
    (window.electronAPI.security as unknown as Record<string, unknown>).listLinkRules = async () => ({ success: true, data: [] });
    await reloadLinkRules();
  });

  // THE regression (EXT-S9): a mail that passed every sender check "may not be from who it claims to be".
  it('names the blocked link when that is all that is wrong', async () => {
    const text = await blocked({});
    expect(text).toContain('This message contains a link you blocked');
    expect(text).not.toContain('may not be from who it claims');
  });

  // Breaks: a forged mail is announced as one with a blocked link only.
  it('still says so when the sender check failed too', async () => {
    expect(await blocked({ authStatus: FAIL })).toContain('This message may not be from who it claims to be');
  });
});

describe('PhishingWarningBanner — the AI thinks this is spam', () => {
  const harmless = { fromName: 'Alice', fromAddress: 'alice@example.net', spamScore: 0, spamReasons: '[]', html: '<p>Hi</p>' };
  const opinion = vi.fn(async (_emailId: string, _accountId?: string): Promise<{ success: boolean; data?: boolean }> => ({ success: true, data: true }));
  const setUserVerdict = vi.fn(async (): Promise<{ success: boolean }> => ({ success: true }));
  let processed: ((done: { emailId: string }) => void) | null = null;
  const offProcessed = vi.fn();
  const button = (m: ReturnType<typeof render>, label: string) => m.all('button').find((b) => b.textContent?.includes(label))!;

  beforeEach(() => {
    opinion.mockReset().mockResolvedValue({ success: true, data: true });
    setUserVerdict.mockReset().mockResolvedValue({ success: true });
    Object.assign(window.electronAPI, {
      agent: { getAiSpamOpinion: opinion, onEmailProcessed: (cb: typeof processed) => { processed = cb; return offProcessed; } },
    });
    Object.assign(window.electronAPI.spam, { setUserVerdict });
  });

  // Breaks: the model's opinion is dropped without a word now that it no longer files mail.
  it('says so above a message nothing else warns about, asking for its own account', async () => {
    const m = render(banner({ ...harmless, accountId: 'acct-b' }));
    await flush();
    expect(opinion).toHaveBeenCalledWith('e1', 'acct-b');
    expect(m.container.textContent).toContain('AI thinks this may be spam.');
    expect(m.container.querySelector('[role="alert"]')).toBeNull();
  });

  // Breaks: "Not spam" is not remembered (the hint is back next time), or a failed save
  // looks like a saved one.
  it('remembers "Not spam" for the message, and keeps the hint when that fails', async () => {
    setUserVerdict.mockResolvedValueOnce({ success: false }).mockRejectedValueOnce(new Error('gone'));
    const m = render(banner({ ...harmless, accountId: 'acct-b' }));
    await flush();
    for (let i = 0; i < 2; i++) {
      await act(async () => { button(m, 'Not spam').click(); });
      await flush();
      expect(m.container.textContent).toContain('Could not save your answer. Try again.');
    }
    await act(async () => { button(m, 'Not spam').click(); });
    await flush();
    expect(setUserVerdict).toHaveBeenLastCalledWith('e1', 'ham', 'acct-b');
    expect(m.container.textContent).toBe('');
  });

  // Breaks: "Move to Spam" does nothing, or moves it here only.
  it('moves the message through the same action as Report spam', async () => {
    const { useEmailStore } = await import('../../../../../src/store/email-store');
    const moveToSpam = vi.fn(async () => {});
    useEmailStore.setState({ moveToSpam });
    const m = render(banner(harmless));
    await flush();
    await act(async () => { button(m, 'Move to Spam').click(); });
    expect(moveToSpam).toHaveBeenCalledExactlyOnceWith('e1');
  });

  // Breaks: an unreadable or missing answer shows a spam warning on good mail.
  it.each([[{ success: true, data: false }], [{ success: false }]])('shows nothing for %j', async (answer) => {
    opinion.mockResolvedValue(answer);
    const m = render(banner(harmless));
    await flush();
    expect(m.container.textContent).toBe('');
  });

  it('shows nothing when the question fails', async () => {
    opinion.mockRejectedValue(new Error('not ready'));
    const m = render(banner(harmless));
    await flush();
    expect(m.container.textContent).toBe('');
  });

  // Breaks: the verdict that arrives while the email is open shows only after reopening it.
  it('appears when the AI finishes this message while it is open', async () => {
    opinion.mockResolvedValue({ success: true, data: false });
    const m = render(banner(harmless));
    await flush();
    opinion.mockResolvedValue({ success: true, data: true });
    await act(async () => { processed!({ emailId: 'another' }); });
    await flush();
    expect(m.container.textContent).toBe('');
    await act(async () => { processed!({ emailId: 'e1' }); });
    await flush();
    expect(m.container.textContent).toContain('AI thinks this may be spam.');
    cleanup();
    expect(offProcessed).toHaveBeenCalled();
  });

  // Breaks: a long chat adds a listener to the app for every message in it, and never takes
  // them away; or one message that closes silences the others.
  it('listens once, however many messages are open, until the last one closes', async () => {
    cleanup();
    opinion.mockResolvedValue({ success: true, data: false });
    const listen = vi.fn((cb: typeof processed) => { processed = cb; return offProcessed; });
    Object.assign(window.electronAPI.agent, { onEmailProcessed: listen });
    offProcessed.mockClear();
    const [first, second] = ['e1', 'e2'].map((emailId) => render(banner({ ...harmless, emailId })));
    await flush();
    expect(listen).toHaveBeenCalledTimes(1);
    first!.unmount();
    expect(offProcessed).not.toHaveBeenCalled();
    opinion.mockResolvedValue({ success: true, data: true });
    await act(async () => { processed!({ emailId: 'e2' }); });
    await flush();
    expect(second!.container.textContent).toContain('AI thinks this may be spam.');
    second!.unmount();
    expect(offProcessed).toHaveBeenCalledTimes(1);
    render(banner(harmless));
    expect(listen).toHaveBeenCalledTimes(2);
  });

  // Breaks: in a conversation the hint shows only on the one message with the security warning.
  it('shows for a message whose security warning is on another one', async () => {
    const m = render(banner({ showWarning: false }));
    await flush();
    expect(m.container.textContent).toContain('AI thinks this may be spam.');
    expect(m.container.textContent).not.toContain('may not be from who it claims');
  });
});
