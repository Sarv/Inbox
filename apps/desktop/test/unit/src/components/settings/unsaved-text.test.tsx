// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GlobalConfirmDialog } from '../../../../../src/components/GlobalConfirmDialog';
import { AISettings } from '../../../../../src/components/settings/ai/AISettings';
import { Settings } from '../../../../../src/components/settings/Settings';
import { holdsUnsavedText } from '../../../../../src/hooks/useUnsavedText';
import { useConfirmStore } from '../../../../../src/store/confirm-service';
import { useEmailStore } from '../../../../../src/store/email-store';
import { setQuietElectronAPI } from '../../../../helpers/mail-window';
import { act, cleanup, fire, render, settle, typeInto, type Mounted } from '../../../../helpers/render';

/**
 * Text typed in a form on a Settings or AI tab, and everything that takes the
 * form off the screen. The real screens and store. (What App does with it, for a
 * notification or a banner: App.settings-routes.test.tsx.)
 *
 * What breaks if this file goes red: a filter, an account or a prompt that took
 * minutes to write is gone without a question, because a notification or another
 * tab was clicked; or the user is asked about text that is long saved.
 */
const ACCOUNT = {
  id: 'acct-me', email: 'me@example.test', smtpConfig: null, smtpConfigured: false,
  imapConfig: { host: 'imap.example.test', port: 993, username: 'me@example.test', security: 'ssl', secure: true, authMethod: 'password' },
};
const PROMPTS = [['reply_draft', 'Reply'], ['categorization_system', 'Sorting']].map(([id, label]) => ({
  id, label, description: null, content: `${id} as stored`, defaultContent: `${id} as stored`, updatedAt: 1, createdAt: 1,
}));
const KEY = { fingerprint: 'A'.repeat(40), keyId: 'A'.repeat(16), userIds: ['me'], emails: [ACCOUNT.email], email: ACCOUNT.email, algorithm: 'curve25519', createdAt: '2026-01-02T00:00:00.000Z', expiresAt: null, isExpired: false, isRevoked: false, isPrivate: true, protection: 'keychain', signByDefault: false, unlocked: true, addedAt: '2026-01-02T00:00:00.000Z' };

const fresh = { ...useEmailStore.getState() };
let view: Mounted;
let stored: Record<string, string>;
const done = async (data?: unknown) => ({ success: true, data });
const press = async (text: string) => {
  const button = view.all('button').find((one) => one.textContent?.trim() === text || one.getAttribute('aria-label') === text);
  if (!button) throw new Error(`no button "${text}"`);
  fire(button, 'click');
  await settle();
};
const field = (name: string) => view.all('input, textarea').find((one) => one.getAttribute('aria-label') === name || one.getAttribute('placeholder') === name) as HTMLInputElement | undefined;
const type = async (name: string, value: string) => { typeInto(field(name) ?? null, value); await settle(); };
const question = () => view.find('[data-confirm-dialog]');

type Way = (screen: 'settings' | 'ai', tab: string) => Promise<void>;
const show: Way = async (screen, tab) => {
  const element = screen === 'settings' ? <Settings initialTab={tab as never} /> : <AISettings initialTab={tab as never} />;
  view = render(<>{element}<GlobalConfirmDialog /></>);
  await settle();
  await settle();
};
const openAccount = async () => { fire(view.all('button').find((one) => one.textContent?.includes(ACCOUNT.email))!, 'click'); await settle(); };

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('sarvinbox-agent-config', JSON.stringify({ enabled: true }));
  stored = Object.fromEntries(PROMPTS.map((prompt) => [prompt.id, prompt.content]));
  setQuietElectronAPI({
    ai: {
      listPromptTemplates: vi.fn(async () => ({ success: true, data: PROMPTS.map((prompt) => ({ ...prompt, content: stored[prompt.id] })) })),
      updatePromptTemplate: vi.fn(async (id: string, content: string) => { stored[id] = content; return { success: true }; }),
    },
    aiSecrets: { set: vi.fn(() => done()) },
    pgp: {
      status: vi.fn(() => done({ keychainAvailable: false })), listOwnKeys: vi.fn(() => done([KEY])), listContactKeys: vi.fn(() => done([])),
      generateKey: vi.fn(() => done(KEY)), importOwnKey: vi.fn(() => done(KEY)),
    },
    spammers: { list: vi.fn(() => done({ spammers: [], total: 0 })), add: vi.fn(() => done()) },
    secureCreds: { hasPassword: vi.fn(() => done(true)), status: vi.fn(() => done({ platform: 'darwin', keyStore: 'available', databaseKey: 'encrypted', databaseKeyProtection: 'encrypted', databaseReadable: true, stores: [] })) },
  });
  useEmailStore.setState({
    ...fresh, connected: true, connectionStatus: 'connected', accounts: [ACCOUNT], activeAccountId: ACCOUNT.id, imapConfig: ACCOUNT.imapConfig, folders: [], labels: [],
  } as never, true);
});
afterEach(() => { cleanup(); useConfirmStore.setState({ current: null }); });

describe('typed text in a form', () => {
  const forms: [string, 'settings' | 'ai', string, () => Promise<void>][] = [
    ['a new filter', 'settings', 'filters', async () => { await press('New filter'); await type('Filter name', 'Bills'); }],
    ['a sender to block', 'settings', 'filters', async () => { await press('Blocked'); await type('Email address', 'ads@shop.test'); }],
    ['an account to add', 'settings', 'accounts', async () => { await press('Add account'); fire(view.all('[role="dialog"] button').find((one) => one.textContent?.includes('Other'))!, 'click'); await settle(); await type('Email address', 'club@example.test'); }],
    ['an account\'s password', 'settings', 'accounts', async () => { await openAccount(); await press('Edit incoming (IMAP)'); typeInto(view.find('input[type="number"]'), '143'); await settle(); }],
    ['an account\'s sending server', 'settings', 'accounts', async () => { await openAccount(); await press('Set up'); await type('smtp.sarv.com', 'smtp.club.test'); }],
    ['another address to send as', 'settings', 'accounts', async () => { await openAccount(); await type('New send-as address', 'sales@example.test'); }],
    ['a key to make', 'settings', 'encryption', async () => type('Your name (optional)', 'Asha Rao')],
    ['a key to import', 'settings', 'encryption', async () => { typeInto(view.all('textarea')[0]!, '-----BEGIN PGP'); await settle(); }],
    ['an AI provider', 'ai', 'providers', async () => { await press('Add provider'); fire(view.all('[role="dialog"] button').find((one) => one.textContent?.includes('OpenAI'))!, 'click'); await settle(); typeInto(view.find('input[type="password"]'), 'sk-1'); await settle(); }],
    ['a new category', 'ai', 'categorization', async () => { await press('Add Category'); await type('e.g. Travel', 'Travel'); }],
    ['a prompt of the agent', 'ai', 'agent', async () => { fire(view.all('button').find((one) => one.textContent?.includes('Sorting'))!, 'click'); typeInto(view.all('textarea')[0]!, 'Sort by colour'); await settle(); }],
    ['a web search key', 'ai', 'agent', async () => { fire(field('Web search while drafting')!, 'click'); await settle(); await type('Tavily key', 'tvly-1'); }],
  ];

  // THE regression: only the name, the signatures and the category prompts were asked about.
  it.each(forms)('counts as unsaved until its form is gone: %s', async (_what, screen, tab, write) => {
    await show(screen, tab);
    expect(holdsUnsavedText()).toBe(false);
    await write();
    expect(holdsUnsavedText()).toBe(true);
    view.unmount();
    expect(holdsUnsavedText()).toBe(false);
  });

  // Breaks: the user is asked to throw away what was just saved.
  it('is saved once its form has stored it', async () => {
    await show('settings', 'filters');
    await press('Blocked');
    await type('Email address', 'ads@shop.test');
    await press('Block');
    expect(holdsUnsavedText()).toBe(false);
    cleanup();

    await show('settings', 'encryption');
    await type('Your name (optional)', 'Asha Rao');
    await type('Passphrase for the new key', 'four words of mine 1');
    await type('Repeat the passphrase', 'four words of mine 1');
    fire(field('Your name (optional)')!.closest('form'), 'submit');
    await settle();
    await settle();
    expect(window.electronAPI.pgp.generateKey).toHaveBeenCalledOnce();
    expect(holdsUnsavedText()).toBe(false);
  });

  // Breaks: one prompt is saved, and what was typed in the other is replaced by its stored text.
  it('stays in the other prompts when one is saved', async () => {
    await show('ai', 'agent');
    const edit = async (label: string, text: string) => {
      fire(view.all('button').find((one) => one.textContent?.includes(label))!, 'click');
      typeInto(view.all('textarea')[0]!, text);
      await settle();
    };
    await edit('Reply', 'Answer in rhyme');
    await edit('Sorting', 'Sort by colour');
    await press('Save');
    await settle();
    expect(stored).toEqual({ reply_draft: 'reply_draft as stored', categorization_system: 'Sort by colour' });
    expect(holdsUnsavedText()).toBe(true);
    fire(view.all('button').find((one) => one.textContent?.includes('Reply'))!, 'click');
    expect(view.all('textarea')[0]).toHaveProperty('value', 'Answer in rhyme');
  });
});

describe('another tab', () => {
  const writePrompt = async () => { fire(view.all('button').find((one) => one.textContent?.includes('Sorting'))!, 'click'); typeInto(view.all('textarea')[0]!, 'Sort by colour'); await settle(); };

  // Breaks: a click on the next tab, or a banner's button, drops the prompt without a word.
  it('asks first; "Cancel" keeps the text, "Discard" opens the tab', async () => {
    await show('ai', 'agent');
    await writePrompt();
    await press('Providers');
    expect(question()?.textContent).toContain('Your changes have not been saved. Discard changes?');
    await press('Cancel');
    expect(view.all('textarea')[0]).toHaveProperty('value', 'Sort by colour');

    // The same for a banner that links to a tab of the open screen.
    view.rerender(<><AISettings initialTab="providers" tabRequestId={1} /><GlobalConfirmDialog /></>);
    await settle();
    expect(question()).not.toBeNull();
    await press('Discard');
    expect(view.container.textContent).toContain('AI providers');
    expect(holdsUnsavedText()).toBe(false);
  });

  // Breaks: a question about nothing on every change of tab; or one about text that outlives its tab.
  it('opens at once when nothing on this one would be lost', async () => {
    await show('settings', 'general');
    await press('Accounts');
    await openAccount();
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await press('General');
    expect(question()).toBeNull();
    expect(view.container.textContent).toContain('Keyboard shortcuts');
  });

  // Breaks: "Add account" was refused for the sake of the text, and its form springs open on the next visit to Accounts.
  it('forgets what it was opened for when the user stays', async () => {
    await show('settings', 'filters');
    await press('Blocked');
    await type('Email address', 'ads@shop.test');
    const consumed = vi.fn();
    view.rerender(<><Settings initialTab="accounts" tabRequestId={1} openAddAccount onAddAccountConsumed={consumed} /><GlobalConfirmDialog /></>);
    await settle();
    expect(consumed).not.toHaveBeenCalled();
    await press('Cancel');
    expect(consumed).toHaveBeenCalledOnce();
    expect(field('Email address')?.value).toBe('ads@shop.test');
  });
});

// THE faults of LT-046. Breaks: a click on X, or Escape, throws away an address or a
// password that was just typed, though every other way out asks first.
describe('closing the window of an account', () => {
  const ways: [string, () => Promise<void>][] = [
    ['its Close button', () => press('Close')],
    ['Escape', async () => { act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); }); await settle(); }],
  ];
  it.each(ways)('asks before typed text goes, by %s', async (_name, leave) => {
    await show('settings', 'accounts');
    await openAccount();
    await type('New send-as address', 'sales@example.test');
    await leave();
    await press('Cancel');
    expect(field('New send-as address')?.value).toBe('sales@example.test');
    await leave();
    await press('Discard');
    expect(field('New send-as address')).toBeUndefined();
    expect(holdsUnsavedText()).toBe(false);
  });
  it.each(ways)('asks nothing when nothing was typed, by %s', async (_name, leave) => {
    await show('settings', 'accounts');
    await openAccount();
    await leave();
    expect(question()).toBeNull();
    expect(field('New send-as address')).toBeUndefined();
  });

  // Breaks: a click beside the window closes it under the question, or loses the text without one.
  it('stays open on a click beside it while something is typed', async () => {
    await show('settings', 'accounts');
    await openAccount();
    await type('New send-as address', 'sales@example.test');
    const backdrop = view.all('[role="dialog"]').at(-1)!;
    fire(backdrop, 'mousedown');
    fire(backdrop, 'click');
    await settle();
    expect(question()).toBeNull();
    expect(field('New send-as address')?.value).toBe('sales@example.test');
  });
});

describe('the two lists of Settings, Filters', () => {
  // THE fault (LT-046). Breaks: "Blocked" and "Filters" change places over a half-written filter, which is gone.
  it('ask before typed text goes with the other one', async () => {
    await show('settings', 'filters');
    await press('Blocked');
    await type('Email address', 'ads@shop.test');
    await press('Filters');
    expect(question()?.textContent).toContain('Discard changes?');
    await press('Cancel');
    expect(field('Email address')?.value).toBe('ads@shop.test');
    fire(view.all('button').filter((one) => one.textContent?.trim() === 'Filters').at(-1)!, 'click');
    await settle();
    await press('Discard');
    expect(field('Email address')).toBeUndefined();
    expect(view.container.textContent).toContain('New filter');
  });
});

describe('a question that lies over a form', () => {
  const escape = async () => { act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); }); await settle(); };

  // Breaks: Escape, pressed to keep the text, closes the form under the question and loses it.
  it.each([
    ['a filter', 'filters', async () => { await press('New filter'); await type('Filter name', 'Bills'); }, () => field('Filter name')?.value === 'Bills'],
    ['an account', 'accounts', async () => { await openAccount(); await type('New send-as address', 'sales@example.test'); }, () => field('New send-as address')?.value === 'sales@example.test'],
  ])('has Escape for itself: %s', async (_what, tab, write, isThere) => {
    await show('settings', tab);
    await write();
    let answer: boolean | undefined;
    act(() => { void useConfirmStore.getState().request({ message: 'Discard changes?' }).then((ok) => { answer = ok; }); });
    await escape();
    expect([answer, question(), isThere()]).toEqual([false, null, true]);
  });
});

describe('the name shown to recipients', () => {
  // Breaks: the name is typed, a notification clicked, and mail goes on under the old one.
  it('is saved when its page goes while it is being typed, and only when it changed', async () => {
    const updateAccount = vi.fn();
    useEmailStore.setState({ updateAccount } as never);
    await show('settings', 'accounts');
    await openAccount();
    const label = view.all('label').find((one) => one.textContent === 'Name shown to recipients') as HTMLLabelElement;
    typeInto(document.getElementById(label.htmlFor), ' Asha Rao ');
    expect(holdsUnsavedText()).toBe(false);
    view.unmount();
    expect(updateAccount.mock.calls).toEqual([[ACCOUNT.id, { name: 'Asha Rao' }]]);

    await show('settings', 'accounts');
    await openAccount();
    view.unmount();
    expect(updateAccount).toHaveBeenCalledOnce();
  });
});
