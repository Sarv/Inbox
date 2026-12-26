// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExtensionBrowser } from '../../../../../src/components/extensions/ExtensionBrowser';
import type { InstalledCopy } from '../../../../../src/components/extensions/ExtensionBrowser';
import { act, cleanup, render, type Mounted } from '../../../../helpers/render';

/**
 * What the Browse tab does around an install.
 *
 * What breaks if this file goes red: an install that fails leaves both tabs showing the state
 * before it (an extension that is there is offered again, one that is gone still listed), or
 * the question about an update does not say it is one.
 */

const item = {
  id: 'otp-code',
  name: 'OTP Finder',
  version: '1.1.0',
  description: 'd',
  author: 'Sarv',
  permissions: ['email:read', 'ui:notify'],
  sourceUrl: 'https://example.test',
  download: { url: 'https://example.test/a.tgz', sha256: 'a'.repeat(64), size: 10 },
  state: 'available',
};

let api: {
  browse: ReturnType<typeof vi.fn>;
  registryDetail: ReturnType<typeof vi.fn>;
  installFromRegistry: ReturnType<typeof vi.fn>;
};
const onInstalled = vi.fn();

const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
  });
const click = async (element: Element | undefined | null) => {
  expect(element).toBeTruthy();
  await act(async () => {
    element!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await settle();
};
const dialogButton = (view: Mounted, text: string) =>
  Array.from(view.find('[role="dialog"]')?.querySelectorAll('button') ?? []).find((node) => node.textContent?.trim() === text);

async function open(installed: InstalledCopy[] = [], over: Record<string, unknown> = {}): Promise<Mounted> {
  api.browse.mockResolvedValue({
    success: true,
    data: { items: [{ ...item, ...over }], registries: [{ url: 'r', ok: true, fromCache: false }] },
  });
  const view = render(<ExtensionBrowser installed={installed} onInstalled={onInstalled} />);
  await settle();
  const button = view.all('button').find((node) => ['Install', 'Update', 'Install again'].includes(node.textContent?.trim() ?? ''));
  await click(button);
  return view;
}

beforeEach(() => {
  onInstalled.mockReset();
  api = {
    browse: vi.fn(),
    registryDetail: vi.fn(async () => ({ success: true, data: item })),
    installFromRegistry: vi.fn(async () => ({ success: true })),
  };
  (window as unknown as Record<string, unknown>).electronAPI = { extensions: api };
});
afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).electronAPI;
});

describe('ExtensionBrowser installing', () => {
  // Regression: after a failed install the Installed tab was not told, so an extension that is
  // installed but cannot start showed nowhere, and Browse went on offering it as new.
  it.each([
    ['refused', async () => ({ success: false, error: 'This extension could not start. It was not installed.' })],
    ['lost on the way', async () => { throw new Error('This extension could not start. It was not installed.'); }],
  ])('reads both lists again when the install is %s, and keeps the reason in the dialog', async (_case, answer) => {
    api.installFromRegistry.mockImplementation(answer);
    const view = await open();
    const reads = api.browse.mock.calls.length;
    await click(dialogButton(view, 'Install'));

    expect(view.find('[role="alert"]')?.textContent).toContain('It was not installed.');
    expect(onInstalled).toHaveBeenCalledTimes(1);
    expect(api.browse.mock.calls.length).toBe(reads + 1);
    // Another go is possible at once.
    expect((dialogButton(view, 'Install') as HTMLButtonElement).disabled).toBe(false);
  });

  // Regression: a finished install leaves the question open, as if nothing had happened.
  it('closes the question and reads both lists again when it worked', async () => {
    const view = await open();
    await click(dialogButton(view, 'Install'));

    expect(view.find('[role="dialog"]')).toBeNull();
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });

  // Regression: an update is asked about as a new install, with nothing marked as new.
  it('asks about an update as an update, against what the installed copy was allowed', async () => {
    const view = await open([{ id: 'otp-code', version: '1.0.0', grantedPermissions: ['email:read'] }], { state: 'update-available' });
    const dialog = view.find('[role="dialog"]')!;

    expect(dialog.textContent).toContain('Update OTP Finder to 1.1.0?');
    expect(dialog.textContent).toContain('One of these is new');
    expect(dialogButton(view, 'Update')).toBeTruthy();
  });

  // Regression: the list reloading behind an open question changes what the question says, so
  // "Update" turns into "Install" (or back) under the reader's pointer.
  it('keeps the question as it was opened while the list behind it changes', async () => {
    api.installFromRegistry.mockResolvedValue({ success: false, error: 'It failed.' });
    const view = await open([{ id: 'otp-code', version: '1.0.0', grantedPermissions: [] }], { state: 'update-available' });
    await click(dialogButton(view, 'Update'));
    view.rerender(<ExtensionBrowser installed={[]} onInstalled={onInstalled} />);
    await settle();

    expect(view.find('[role="dialog"]')?.textContent).toContain('Update OTP Finder to 1.1.0?');
  });
});
