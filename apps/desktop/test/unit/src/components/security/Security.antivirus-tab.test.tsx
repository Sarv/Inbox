// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Security } from '../../../../../src/components/security/Security';
import { useConfirmStore } from '../../../../../src/store/confirm-service';
import { act, cleanup, fire, render, settle, typeInto, type Mounted } from '../../../../helpers/render';

// Security's Antivirus tab exists only while the Sarv scanner extension is on.
// A regression here is a setup screen offered for an extension that is off (a
// sign-in nothing uses), no way to reach setup while it is on, or a "Set up
// antivirus" button that opens Security on the wrong tab.

/**
 * Every API the Security tabs call, answering "nothing here". Each name gets
 * one stable object or function: a fresh one per read would look like a new
 * dependency to every effect and re-run it forever.
 */
const stable = new Map<string, unknown>();
function quietApi(namespace: string): unknown {
  const key = `ns:${namespace}`;
  if (!stable.has(key)) {
    stable.set(key, new Proxy({}, { get: (_target, name) => {
      const id = `${namespace}.${String(name)}`;
      if (!stable.has(id)) stable.set(id, String(name).startsWith('on') ? () => () => {} : async () => ({ success: false }));
      return stable.get(id);
    } }));
  }
  return stable.get(key);
}

const getInfo = vi.fn();
const getSetup = vi.fn();
let view: Mounted;

const tabButtons = () => view.all('nav[aria-label="Security sections"] button').map(button => button.textContent);
const antivirusShown = () => view.container.textContent?.includes('Sarv Antivirus') ?? false;

beforeEach(() => {
  vi.clearAllMocks();
  getSetup.mockResolvedValue({ success: true, data: { endpoint: '', configured: false, enabled: false, allowedAccountIds: [], allowBody: false, accounts: [] } });
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({
    extensions: { getInfo },
    antivirus: { getSetup, getUnscannedWarningPreferences: async () => ({ success: true, data: { suppressedAccountIds: [] } }), cancelSarvOAuth: async () => ({ success: true }) },
  } as Record<string, unknown>, { get: (target, name) => target[String(name)] ?? quietApi(String(name)) });
});
afterEach(() => cleanup());

describe('Security → Antivirus', () => {
  // Breaks: the tab (and its sign-in) shows for an extension the user switched off.
  it.each([
    ['switched off', { success: true, data: { enabled: false } }],
    ['not installed', { success: false, error: 'not found' }],
  ])('is not offered when the extension is %s, and a link to it opens Overview', async (_case, answer) => {
    getInfo.mockResolvedValue(answer);
    view = render(<Security initialTab="antivirus" />);
    await settle();
    expect(getInfo).toHaveBeenCalledWith('clamav-scan');
    expect(tabButtons()).not.toContain('Antivirus');
    expect(antivirusShown()).toBe(false);
    expect(getSetup).not.toHaveBeenCalled();
  });

  // Breaks: an unreadable extension state shows the tab anyway.
  it('is not offered when the extension state cannot be read', async () => {
    getInfo.mockRejectedValue(new Error('ipc closed'));
    view = render(<Security />);
    await settle();
    expect(tabButtons()).not.toContain('Antivirus');
  });

  // Breaks: with the extension on there is no way to reach scanner setup.
  it('is offered while the extension is on, and a link opens it', async () => {
    getInfo.mockResolvedValue({ success: true, data: { enabled: true } });
    view = render(<Security initialTab="antivirus" />);
    await settle();
    expect(tabButtons()).toContain('Antivirus');
    expect(antivirusShown()).toBe(true);
    expect(getSetup).toHaveBeenCalledWith('clamav-scan');
  });

  // Breaks: "Set up antivirus" while Security is already open leaves it on
  // the tab the user was reading.
  it('switches to Antivirus on a new request while Security is open', async () => {
    getInfo.mockResolvedValue({ success: true, data: { enabled: true } });
    view = render(<Security tabRequestId={1} />);
    await settle();
    expect(antivirusShown()).toBe(false);
    view.rerender(<Security initialTab="antivirus" tabRequestId={2} />);
    await settle();
    expect(antivirusShown()).toBe(true);
  });
});

describe('Security: from one tab to another', () => {
  // Breaks: in a narrow window the tab a link has opened is outside the bar, and nothing shows where one is.
  it('scrolls the open tab into sight, also one that comes late', async () => {
    const shown: Array<string | null> = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) { shown.push(this.textContent); };
    try {
      getInfo.mockResolvedValue({ success: true, data: { enabled: true } });
      view = render(<Security initialTab="antivirus" />);
      await settle(); // the tab is there once the extension has answered
      expect(shown.at(-1)).toBe('Antivirus');
      fire(view.all('nav[aria-label="Security sections"] button').find((button) => button.textContent === 'Spam') ?? null, 'click');
      expect(shown.at(-1)).toBe('Spam');
      expect(view.all('nav [aria-current="page"]').map((button) => button.textContent)).toEqual(['Spam']);
    } finally { Element.prototype.scrollIntoView = original; }
  });

  // Breaks: the sender one was about to block is gone with a click on the next tab, without a word.
  it('asks before it takes a form with typed text away', async () => {
    getInfo.mockResolvedValue({ success: true, data: { enabled: false } });
    view = render(<Security initialTab="senders" />);
    await settle();
    const tab = (name: string) => fire(view.all('nav[aria-label="Security sections"] button').find((button) => button.textContent === name) ?? null, 'click');
    const field = () => view.find('input[type="email"], input[placeholder*="@"]') as HTMLInputElement | null;
    typeInto(field(), 'spam@bad.example');
    tab('Spam');
    expect(useConfirmStore.getState().current?.title).toBe('Discard changes?');
    await act(async () => useConfirmStore.getState().resolve(false));
    expect(field()?.value).toBe('spam@bad.example');
    tab('Spam');
    await act(async () => useConfirmStore.getState().resolve(true));
    expect(field()?.value).not.toBe('spam@bad.example');
    useConfirmStore.setState({ current: null });
    tab('Overview'); // nothing typed: no question
    expect(useConfirmStore.getState().current).toBeNull();
  });
});
