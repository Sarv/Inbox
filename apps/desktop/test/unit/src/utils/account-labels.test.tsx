// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, cleanup, render, settle } from '../../../helpers/render';

/**
 * Labels of a mail that is not in the active account ("All Inboxes"). What breaks
 * for the user: no chip on a labelled mail, its label unticked in the Label menu,
 * or another account's colour or old name for it.
 */
const store = { labels: [{ id: 'a1', name: 'Work', color: '#111111' }], activeAccountId: 'acct-a' as string | null, loadLabels: vi.fn(async () => {}) };
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((select: (state: typeof store) => unknown) => select(store), { getState: () => store }),
}));

const { LabelChips } = await import('../../../../src/components/LabelChips');
const { LabelMenu } = await import('../../../../src/components/LabelMenu');
const { accountLabels, labelsChangedIn } = await import('../../../../src/utils/account-labels');

let lists: Record<string, { success: boolean; data?: unknown[] }>;
const list = vi.fn(async (accountId?: string) => lists[accountId ?? '']);
const onToggle = vi.fn();
const chips = (view: ReturnType<typeof render>) => view.all('span[style]').map((chip) => chip.textContent);

beforeEach(() => {
  lists = { 'acct-b': { success: true, data: [{ id: 'b1', name: 'Moss', color: '#00ff00' }, { id: 'b2', name: 'Work', color: '#222222' }] } };
  store.activeAccountId = 'acct-a';
  (window as unknown as { electronAPI: unknown }).electronAPI = { labels: { list } };
  accountLabels.clear();
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('labels of the account a mail is in', () => {
  // Breaks: a labelled mail of another account has no chip, in the list and in the reader.
  it("shows the chips of another account's mail once its labels are read, asked for once", async () => {
    const view = render(<><LabelChips tags="|INBOX|Moss|" accountId="acct-b" /><LabelChips tags="|Moss|" accountId="acct-b" /></>);
    expect(chips(view)).toEqual([]);
    await settle();
    expect(chips(view)).toEqual(['Moss', 'Moss']);
    expect(list.mock.calls).toEqual([['acct-b']]);
  });

  // Breaks: the open account's own chips cost a request each, or wear another account's colour.
  it('takes the active account from the store', async () => {
    const view = render(<><LabelChips tags="|Work|" accountId="acct-a" /><LabelChips tags="|Work|" /></>);
    await settle();
    expect(chips(view)).toEqual(['Work', 'Work']);
    expect((view.all('span[style]') as HTMLElement[]).map((chip) => chip.style.color)).toEqual(['#111111', '#111111']);
    expect(list).not.toHaveBeenCalled();
  });

  // Breaks: after renaming a label and switching account, "All Inboxes" shows the old name until a restart.
  it('reads them again after the active account changed', async () => {
    const view = render(<LabelChips tags="|Moss|Lichen|" accountId="acct-b" />);
    await settle();
    expect(chips(view)).toEqual(['Moss']);
    store.activeAccountId = 'acct-b';
    store.labels = [{ id: 'b1', name: 'Lichen', color: '#00ff00' }];
    view.rerender(<LabelChips tags="|Moss|Lichen|" accountId="acct-b" />);
    expect(chips(view)).toEqual(['Lichen']);
    lists['acct-b'] = { success: true, data: store.labels };
    store.labels = [];
    store.activeAccountId = 'acct-a';
    view.rerender(<LabelChips tags="|Moss|Lichen|" accountId="acct-b" />);
    await settle();
    expect(chips(view)).toEqual(['Lichen']);
  });

  // Breaks: a label the Inbox Agent made for a mail is in no sidebar and on no row until the window is loaded again.
  it('reads them again when main says that they changed, in the account it names', async () => {
    const view = render(<LabelChips tags="|Moss|Fern|" accountId="acct-b" />);
    await settle();
    expect(chips(view)).toEqual(['Moss']);
    lists['acct-b'] = { success: true, data: [{ id: 'b1', name: 'Moss', color: '#00ff00' }, { id: 'b3', name: 'Fern', color: '#333333' }] };
    act(() => labelsChangedIn('acct-b'));
    await settle();
    expect(chips(view)).toEqual(['Moss', 'Fern']);
    expect(store.loadLabels).not.toHaveBeenCalled();
    act(() => labelsChangedIn('acct-a'));
    expect(store.loadLabels).toHaveBeenCalledOnce();
    list.mockClear();
    act(() => labelsChangedIn('acct-c')); // nothing of it is shown
    expect(list).not.toHaveBeenCalled();
  });

  // Breaks: "Apply" in the Label menu takes a label off, because it stood unticked while the
  // account's labels were still being read.
  it('ticks what the mail carries, however late the labels arrive, and changes only what was clicked', async () => {
    const view = render(<LabelMenu applied={new Set(['INBOX', 'read', 'Moss'])} onToggle={onToggle} accountId="acct-b" />);
    act(() => view.byLabel('Label')!.click());
    await settle();
    const row = (name: string) => [...document.querySelectorAll('button')].find((button) => button.textContent === name)!;
    expect(row('Moss').querySelector('svg')).not.toBeNull();
    expect(row('Work').querySelector('svg')).toBeNull();
    act(() => row('Work').click());
    act(() => row('Apply').click());
    expect(onToggle.mock.calls).toEqual([['Work', true]]);
  });

  // THE regression (5-26): Apply also undid what happened to the mail while the menu was open. Read on
  // the phone, it was unread again; archived elsewhere, it was back in the Inbox; a star was lost.
  it('Apply leaves alone what changed on the mail while the menu was open', async () => {
    const menu = (tags: string[]) => <LabelMenu applied={new Set(tags)} onToggle={onToggle} accountId="acct-b" />;
    const view = render(menu(['INBOX', 'Moss']));
    act(() => view.byLabel('Label')!.click());
    await settle();
    view.rerender(menu(['Archive', 'read', 'starred', 'important', 'Moss']));
    const row = (name: string) => [...document.querySelectorAll('button')].find((button) => button.textContent === name)!;
    act(() => row('Work').click());
    act(() => row('Moss').click());
    act(() => row('Apply').click());
    expect(onToggle.mock.calls).toEqual([['Moss', false], ['Work', true]]);
  });

  // Breaks: a label made in the menu for a mail of another account gets no chip until a restart.
  it('reads the labels again whenever the menu opens', async () => {
    const view = render(<><LabelMenu applied={new Set()} onToggle={onToggle} accountId="acct-b" /><LabelChips tags="|Fern|" accountId="acct-b" /></>);
    await settle();
    lists['acct-b'] = { success: true, data: [{ id: 'b3', name: 'Fern', color: '#00ff00' }] };
    act(() => view.byLabel('Label')!.click());
    await settle();
    expect(chips(view).filter((name) => name === 'Fern').length).toBe(1);
  });

  // Breaks: one failed read counts as "this account has no labels", and nobody asks again.
  it('keeps the chips it has when a later read fails', async () => {
    const view = render(<LabelChips tags="|Moss|" accountId="acct-b" />);
    await settle();
    lists['acct-b'] = { success: false };
    await act(async () => { await accountLabels.reload('acct-b'); });
    expect(chips(view)).toEqual(['Moss']);
  });
});
