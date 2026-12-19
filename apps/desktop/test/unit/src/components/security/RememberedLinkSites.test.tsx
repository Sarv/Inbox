// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RememberedLinkSites } from '../../../../../src/components/security/RememberedLinkSites';
import { Security } from '../../../../../src/components/security/Security';
import { cleanup, fire, render, settle } from '../../../../helpers/render';

/**
 * Security → Trusted & blocked links → "Sites that open without asking": the
 * sites the link warning was told "Don't ask again" for.
 *
 * What breaks if this file goes red: the user cannot see that links to some
 * sites skip the warning, or cannot take that back; an unreadable list is
 * shown as "None" (the opposite fact); or "Forget all" claims a clear main did
 * not confirm.
 */

type Answer = { success: boolean; data?: { count: number }; error?: string };

function mount(options: { count?: Answer; forget?: Answer | Error } = {}) {
  const getRememberedLinkSites = vi.fn(async () => options.count ?? { success: true, data: { count: 3 } });
  const forgetRememberedLinkSites = vi.fn(async () => {
    if (options.forget instanceof Error) throw options.forget;
    return options.forget ?? { success: true, data: { count: 0 } };
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    security: { getRememberedLinkSites, forgetRememberedLinkSites, listLinkRules: async () => ({ success: true, data: [] }) },
  };
  return { getRememberedLinkSites, forgetRememberedLinkSites };
}

const forgetButton = (view: ReturnType<typeof render>) =>
  view.all('button').find((button) => button.textContent === 'Forget all') as HTMLButtonElement;
const status = (view: ReturnType<typeof render>) => view.find('[role="status"]')?.textContent ?? '';

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('RememberedLinkSites', () => {
  // Breaks: the count is not shown, so links silently skip the warning.
  it('shows how many sites open without asking', async () => {
    mount();
    const view = render(<RememberedLinkSites />);
    expect(status(view)).toBe('Checking…');
    expect(forgetButton(view).disabled).toBe(true);
    await settle();

    expect(status(view)).toContain('3 sites you chose');
    expect(forgetButton(view).disabled).toBe(false);
  });

  // Breaks: the page says every link to a remembered site skips the warning,
  // when only its https links on the usual port do (CASA 5.1.2 review), or
  // stops saying that shorteners, http links and unusual ports always ask.
  it('says only secure links of a remembered site skip the warning', async () => {
    mount();
    const view = render(<RememberedLinkSites />);
    await settle();
    expect(status(view)).toContain('Their secure (https) links open in your browser without asking.');
    expect(view.container.textContent).toContain('link-shortening service');
    expect(view.container.textContent).toContain('and so do links that are not secure (http) or go to an unusual port.');
  });

  // Breaks: singular/plural wording, or "Forget all" offered with nothing to forget.
  it('words one site and none correctly, and disables Forget all at none', async () => {
    mount({ count: { success: true, data: { count: 1 } } });
    const one = render(<RememberedLinkSites />);
    await settle();
    expect(status(one)).toContain('1 site you chose');
    one.unmount();

    mount({ count: { success: true, data: { count: 0 } } });
    const none = render(<RememberedLinkSites />);
    await settle();
    expect(status(none)).toContain('None. Every link to another site asks');
    expect(forgetButton(none).disabled).toBe(true);
  });

  // Breaks: "Forget all" does not reach main, or the count does not follow.
  it('forgets them all and shows the count main read back', async () => {
    const { forgetRememberedLinkSites } = mount();
    const view = render(<RememberedLinkSites />);
    await settle();

    fire(forgetButton(view), 'click');
    await settle();

    expect(forgetRememberedLinkSites).toHaveBeenCalledOnce();
    expect(status(view)).toContain('None.');
    expect(forgetButton(view).disabled).toBe(true);
  });

  // THE fail-closed wording: an unreadable list is not "None", and Forget all
  // stays available because it is how a damaged list is cleared.
  it('says the list could not be read, and still offers Forget all', async () => {
    mount({ count: { success: false, error: 'unreadable' } });
    const view = render(<RememberedLinkSites />);
    await settle();

    expect(status(view)).toContain("couldn't be read");
    expect(status(view)).not.toContain('None');
    expect(forgetButton(view).disabled).toBe(false);
  });

  // Breaks: a forget main could not confirm (or a broken bridge) shows "None".
  it('does not claim a clear that main could not confirm', async () => {
    mount({ forget: { success: false, error: 'unreadable' } });
    const view = render(<RememberedLinkSites />);
    await settle();
    fire(forgetButton(view), 'click');
    await settle();
    expect(status(view)).toContain("couldn't be read");

    cleanup();
    mount({ forget: new Error('IPC gone') });
    const broken = render(<RememberedLinkSites />);
    await settle();
    fire(forgetButton(broken), 'click');
    await settle();
    expect(status(broken)).toContain("couldn't be read");
  });

  // Breaks: an older preload without the bridge (or a throw) crashes the page.
  it('reads as unreadable when the bridge is missing or throws', async () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = { security: {} };
    const missing = render(<RememberedLinkSites />);
    await settle();
    expect(status(missing)).toContain("couldn't be read");
    cleanup();

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      security: { getRememberedLinkSites: async () => { throw new Error('IPC gone'); } },
    };
    const throwing = render(<RememberedLinkSites />);
    await settle();
    expect(status(throwing)).toContain("couldn't be read");
  });

  // Breaks: an answer that lands after the user left the page updates an
  // unmounted component (React warns, and the state write is lost work).
  it('ignores an answer that arrives after it unmounted', async () => {
    let answer!: (value: Answer) => void;
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      security: { getRememberedLinkSites: () => new Promise<Answer>((resolve) => { answer = resolve; }) },
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = render(<RememberedLinkSites />);
    view.unmount();
    answer({ success: true, data: { count: 2 } });
    await settle();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  // Breaks: the section is not where users look for link trust.
  it('is on the Security page under Trusted & blocked links', async () => {
    mount();
    const view = render(<Security initialTab="links" />);
    await settle();
    expect(view.find('[data-testid="remembered-link-sites"]')).not.toBeNull();
    expect(view.container.textContent).toContain('Sites that open without asking');
  });
});
