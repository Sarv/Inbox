// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Security } from '../../../../../src/components/security/Security';
import { cleanup, render, settle, type Mounted } from '../../../../helpers/render';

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
