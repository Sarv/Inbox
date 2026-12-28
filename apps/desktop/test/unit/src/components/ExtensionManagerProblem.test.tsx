// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExtensionManager } from '../../../../src/components/ExtensionManager';
import { dateAndTime } from '../../../../src/utils/clock';
import { act, fire, render } from '../../../helpers/render';

/**
 * The line on the Extensions page saying why an extension is not working. This is where someone
 * goes after a card, and the only record once the card is gone. An old extension using
 * a Node API it no longer has must never just look switched on and do nothing.
 */

const manifest = {
  id: 'old',
  name: 'Old Extension',
  version: '1.0.0',
  description: 'd',
  author: 'a',
  permissions: [],
};

function stubApi(info: { state: string; error?: string; manifest?: object | null; problems?: { count: number; lastAt: number } }) {
  (window as unknown as Record<string, unknown>).electronAPI = {
    extensions: {
      list: async () => ({
        success: true,
        data: [{ id: 'old', version: '1.0.0', enabled: true, grantedPermissions: [], path: '/x', source: 'local', settings: {}, installedAt: 1 }],
      }),
      getInfo: async () => ({ success: true, data: { manifest, enabled: true, path: '/x', workflowIds: [], ...info } }),
      browse: async () => ({ success: true, data: { items: [], registries: [] } }),
    },
  };
}

async function mount() {
  const view = render(<ExtensionManager />);
  await act(async () => {
    for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
  });
  return view;
}

describe('ExtensionManager: an extension that is not working', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).electronAPI;
  });

  // The upgrade case: it failed to start, and this names what it needs.
  it('says why when it failed to start', async () => {
    stubApi({ state: 'error', error: 'This extension uses Node\'s "fs"' });
    const view = await mount();

    expect(view.container.textContent).toContain('This extension uses Node\'s "fs"');
    view.unmount();
  });

  // It stays active when only part of it needs Node, as when a workflow does. Showing
  // the line only in the error state would leave it looking fine and failing on every mail.
  it('says why when it is running but part of it fails', async () => {
    stubApi({ state: 'active', error: 'This extension uses Node\'s "process"' });
    const view = await mount();

    expect(view.container.textContent).toContain('This extension uses Node\'s "process"');
    view.unmount();
  });

  // Breaks (LT-132): a copy whose files are gone says "No description" and nothing about why it does not run.
  it('says that a file is missing, for a copy that did not load', async () => {
    stubApi({ state: 'error', error: 'A file of this extension is missing, so it cannot run. Install it again.', manifest: null });
    const view = await mount();
    expect(view.container.textContent).toContain('A file of this extension is missing');
    expect(view.container.textContent).not.toContain('No description');
    view.unmount();
  });

  // Breaks (LT-135): a permission that was refused at the install is listed as if the extension had it.
  it('marks the permissions it asks for and was not given', async () => {
    stubApi({ state: 'active', manifest: { ...manifest, permissions: ['email:read', 'ui:panel'] } });
    const extensions = window.electronAPI.extensions as unknown as { list(): Promise<{ data: Array<{ grantedPermissions: string[] }> }> };
    const listed = await extensions.list();
    listed.data[0].grantedPermissions = ['email:read'];
    extensions.list = async () => listed;
    const view = await mount();
    fire(view.byLabel('Show details'), 'click');
    const refused = view.all('span').filter((span) => /\(not allowed\)$/.test(span.textContent ?? ''));
    expect(refused).toHaveLength(1);
    expect(refused[0].textContent).toMatch(/panel/i);
    view.unmount();
  });

  // Its own code fails on every mail, and none of that stops it: a green tick then says all
  // is well while the extension does nothing at all.
  it('does not show green for one that keeps failing, and says when it last did', async () => {
    const lastAt = Date.UTC(2026, 11, 24, 9, 30);
    stubApi({ state: 'active', problems: { count: 12, lastAt } });
    const view = await mount();

    expect(view.container.textContent).toContain('Had problems 12 times since it started');
    expect(view.container.textContent).toContain(dateAndTime(lastAt));
    expect(view.container.querySelector('svg.text-green-500.h-4')).toBeNull();
    expect(view.container.querySelector('svg.text-amber-500')).not.toBeNull();
    view.unmount();
  });

  // An old count beside "could not start", or on one that is off, describes a run that is over.
  it('says nothing about old problems when it is not running', async () => {
    stubApi({ state: 'error', error: 'It stopped.', problems: { count: 12, lastAt: 1 } });
    const view = await mount();
    expect(view.container.textContent).toContain('It stopped.');
    expect(view.container.textContent).not.toContain('Had problems');
    view.unmount();
  });

  it('says nothing when nothing is wrong', async () => {
    stubApi({ state: 'active' });
    const view = await mount();

    expect(view.container.textContent).toContain('Old Extension');
    expect(view.container.textContent).not.toContain('uses Node');
    view.unmount();
  });
});

describe('ExtensionManager: extensions held back at launch', () => {
  const stubHeld = (held: string[], startHeldBack = vi.fn(async () => ({ success: true }))) => {
    stubApi({ state: 'error', error: 'Not started' });
    const extensions = (window as unknown as { electronAPI: { extensions: Record<string, unknown> } }).electronAPI.extensions;
    extensions.getHeldBack = async () => held;
    extensions.startHeldBack = startHeldBack;
    return startHeldBack;
  };
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).electronAPI;
  });

  // The crash-loop backstop only works if this is the way back: the card sends people here.
  it('offers the way back, and takes it', async () => {
    const start = stubHeld(['old']);
    const view = await mount();
    expect(view.container.textContent).toContain('Extensions did not start');
    expect(view.container.textContent).toContain('untouched');

    const button = view.all('button').find((node) => node.textContent?.trim() === 'Turn extensions back on');
    await act(async () => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
    });

    expect(start).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('says nothing when nothing is held back', async () => {
    stubHeld([]);
    const view = await mount();
    expect(view.container.textContent).not.toContain('Extensions did not start');
    view.unmount();
  });
});
