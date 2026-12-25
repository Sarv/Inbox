// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AISettings } from '../../../../../../src/components/settings/ai/AISettings';
import { useEmailStore } from '../../../../../../src/store/email-store';
import { act, cleanup, fire, render, settle } from '../../../../../helpers/render';

/**
 * The whole AI page with its real tabs and no account (LT-106). What breaks if this
 * file fails: the page speaks of categories that could not be loaded and offers to
 * start sorting, main writes an error for every question it cannot answer, and
 * nothing says that an account is what is missing.
 */

/** The questions main can answer only from a mailbox, as they were asked. */
let asked: string[];
const answers = (group: string) => new Proxy({}, {
  get: (_target, name: string) => {
    if (name.startsWith('on')) return () => () => {};
    return async () => { asked.push(`${group}.${name}`); return { success: false, error: 'No mailbox is open.' }; };
  },
});
const account = { id: 'acct-a', email: 'asha@example.com', imapConfig: {}, smtpConfig: null, smtpConfigured: false };
const button = (view: ReturnType<typeof render>, label: string) => view.all('button').find((row) => row.textContent?.trim() === label);

beforeEach(() => {
  asked = [];
  localStorage.clear();
  window.electronAPI = {
    ai: answers('ai'), agent: answers('agent'), emails: answers('emails'),
    aiSecrets: { list: async () => ({ success: true, data: [] }) }, // main's own store, not a mailbox
  } as unknown as typeof window.electronAPI;
  useEmailStore.setState({ accounts: [], accountsToAdd: [] });
});
afterEach(cleanup);

describe('the AI page without an account', () => {
  it.each([
    ['Dashboard', 'This page shows what AI does with your mail. Add a mailbox to use it.'],
    ['Categorization', 'Every account has its own categories. Add a mailbox to see them.'],
  ])('%s says that one is needed, once, and offers to add it', async (tab, why) => {
    const view = render(<AISettings />);
    fire(button(view, tab)!, 'click');
    await settle();
    const text = view.container.textContent!;
    expect(text.split('No account connected')).toHaveLength(2);
    expect(text).toContain(why);
    expect(text).not.toMatch(/could not|Start Processing|Save Changes/i);
    const form = vi.fn();
    document.addEventListener('sarvinbox:add-account', form, { once: true });
    fire(button(view, 'Add account')!, 'click');
    expect(form).toHaveBeenCalledOnce();
  });

  it('asks main for nothing that only a mailbox can answer, on any tab', async () => {
    const view = render(<AISettings />);
    for (const tab of ['Providers', 'Categorization', 'Conversation Mode', 'Email Agent', 'Dashboard']) {
      fire(button(view, tab)!, 'click');
      await settle();
    }
    expect(asked).toEqual([]);
  });

  // Breaks: the switches that need no account, AI Assist first of all, cannot be reached.
  it('still has the settings of the Email Agent, and asks for its prompts once there is an account', async () => {
    const view = render(<AISettings initialTab="agent" />);
    await settle();
    expect(view.container.textContent).toContain('AI Assist');
    act(() => { useEmailStore.setState({ accounts: [account] }); });
    await settle();
    expect(asked).toEqual(['ai.listPromptTemplates']);
  });

  it('shows the pages again once there is one', async () => {
    const view = render(<AISettings />);
    act(() => { useEmailStore.setState({ accounts: [account] }); });
    await settle();
    expect(view.container.textContent).not.toContain('No account connected');
    expect(asked).toContain('ai.getCategoryDefinitions');
  });
});
