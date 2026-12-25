// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InboxAssistant, type InboxAssistantViewState } from '../../../../../src/components/assistant/InboxAssistant';
import type { ConfirmOptions } from '../../../../../src/components/ConfirmDialog';
import type { InboxAssistantChat, InboxAssistantExchange, InboxAssistantRequest, InboxAssistantResult } from '../../../../../src/types/inbox-assistant';
import type { InboxAgentChangeSet, InboxAgentChangeSetRequest } from '../../../../../src/types/inbox-assistant-changes';
import { act, cleanup, fire, render, settle, toggle, typeInto } from '../../../../helpers/render';

const confirm = vi.hoisted(() => vi.fn<(_options: ConfirmOptions) => Promise<boolean>>());
vi.mock('../../../../../src/store/confirm-service', () => ({ requestConfirm: confirm }));
const ok = <T,>(data: T): InboxAssistantResult<T> => ({ success: true, data });
const accounts = [{ id: 'work', email: 'owner@example.test' }];
const home = { id: 'home', email: 'home@example.test' };
const shop = { id: 'shop', email: 'shop@example.test' };
const stored = new Map<string, InboxAssistantChat>();
const state = vi.fn<(_state: InboxAssistantViewState) => void>();
const latest = () => state.mock.calls.at(-1)![0];

function chat(id: string, exchanges: InboxAssistantExchange[] = []): InboxAssistantChat {
  return { id, title: id === 'chat-a' ? 'Original conversation' : 'Other conversation', createdAt: 1, updatedAt: 1, exchangeCount: exchanges.length, exchanges };
}
/** A saved answer with one change card: two emails, the second protected (unticked until the user ticks it). */
function savedChange(action: InboxAgentChangeSet['action'] = 'trash', status: InboxAgentChangeSet['status'] = 'pending'): InboxAssistantExchange {
  const now = Date.now();
  const item = { accountId: 'work', accountEmail: 'owner@example.test', from: 'sender@example.test', date: 1_720_000_000, status: 'pending' as const };
  return {
    id: 'exchange-a', chatId: 'chat-a', question: 'Tidy my inbox', accountIds: ['work'], createdAt: now, status: 'completed',
    answer: { text: 'I prepared a change for you to approve.', sources: [], coverage: [], warnings: [] },
    changeSets: [{ id: 'set-a', label: 'C1', action, summary: action === 'trash' ? 'Move 2 emails to Trash' : 'Mark 2 emails read', createdAt: now,
      approveBy: status === 'pending' ? now + 60_000 : now - 1, undoBy: 0, status,
      items: [{ ...item, id: 'routine', emailId: 'email-a', threadId: 'thread-a', subject: 'Weekly digest' },
        { ...item, id: 'report', emailId: 'email-b', threadId: 'thread-b', subject: 'Important report', protectedReason: 'Marked important by you' }] }],
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const api = {
  accounts: vi.fn(async () => ok(accounts)),
  chats: vi.fn(async () => ok({ chats: [...stored.values()].map(({ exchanges: _exchanges, ...summary }) => summary), activeChatId: 'chat-a' })),
  chat: vi.fn(async (id: string) => ok(stored.get(id)!)),
  ask: vi.fn<(_request: InboxAssistantRequest) => Promise<InboxAssistantResult<InboxAssistantExchange>>>(),
  changeSet: vi.fn<(_request: InboxAgentChangeSetRequest) => Promise<InboxAssistantResult<InboxAssistantExchange>>>(),
  onActivity: vi.fn(() => () => {}),
  cancel: vi.fn<(_requestId: string) => Promise<InboxAssistantResult<{ requestId: string }>>>(),
};
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  stored.clear();
  stored.set('chat-a', chat('chat-a', [savedChange()]));
  stored.set('chat-b', chat('chat-b'));
  confirm.mockReset();
  api.ask.mockReset();
  api.changeSet.mockReset().mockImplementation(async () => ok(savedChange()));
  Object.assign(window, { electronAPI: { inboxAssistant: api } });
});
afterEach(cleanup);
async function mount() {
  const view = render(<InboxAssistant initialView="conversation" onStateChange={state} />);
  await settle();
  return view;
}
function selectReport(view: ReturnType<typeof render>) {
  toggle(view.byLabel('Include: Important report (owner@example.test)'));
}
function textButton(view: ReturnType<typeof render>, text: string) {
  return view.all('button').find(button => button.textContent?.trim() === text) ?? null;
}

describe('a chat asked for from outside', () => {
  // Breaks: "Awaiting your approval" opens the panel at the overview, or at another chat, and the card is not to be seen.
  it.each(['overview', 'chat-b'])('is opened at its card from %s', async from => {
    const shown: Array<string | null> = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) { shown.push(this.getAttribute('data-approval-card')); };
    try {
      const view = render(<InboxAssistant onStateChange={state} />); await settle();
      if (from !== 'overview') { fire(view.byLabel('Open conversation: Other conversation'), 'click'); await settle(); expect(view.find('h1')?.textContent).toBe('Other conversation'); }
      view.rerender(<InboxAssistant onStateChange={state} reveal={{ turn: 1, chatId: 'chat-a', cardId: 'set-a' }} />); await settle();
      expect(view.find('h1')?.textContent).toBe('Original conversation');
      expect(view.find('[data-approval-card="set-a"]')).not.toBeNull();
      expect(shown.filter(Boolean)).toEqual(['set-a']);
      // Drawn again, it is not asked for again; asked again, it is shown again.
      view.rerender(<InboxAssistant onStateChange={state} compact reveal={null} />); await settle();
      expect(shown.filter(Boolean)).toEqual(['set-a']);
      view.rerender(<InboxAssistant onStateChange={state} compact reveal={{ turn: 2, chatId: 'chat-a', cardId: 'set-a' }} />); await settle();
      expect(shown.filter(Boolean)).toEqual(['set-a', 'set-a']);
    } finally { Element.prototype.scrollIntoView = original; }
  });

  // Breaks: a click on the line about work that was never in a chat ends in an error.
  it('is left as it is when no chat is named, or the card is gone', async () => {
    const view = await mount();
    view.rerender(<InboxAssistant initialView="conversation" onStateChange={state} reveal={{ turn: 1, chatId: null, cardId: null }} />); await settle();
    expect(view.find('h1')?.textContent).toBe('Original conversation');
    view.rerender(<InboxAssistant initialView="conversation" onStateChange={state} reveal={{ turn: 2, chatId: 'chat-b', cardId: 'gone"]' }} />); await settle();
    expect(view.find('h1')?.textContent).toBe('Other conversation');
  });
});

describe('accounts added or removed while the app runs', () => {
  const scope = (view: ReturnType<typeof render>) => { const trigger = view.byLabel('Search accounts') ?? view.find('[aria-haspopup]'); return view.container.textContent!.match(/All accounts \(\d\)|\d of \d accounts/)?.[0] ?? trigger?.textContent ?? null; };
  const withKey = (key: string, visible = true) => <InboxAssistant initialView="conversation" onStateChange={state} accountKey={key} visible={visible} />;
  beforeEach(() => { api.accounts.mockImplementation(async () => ok([accounts[0]!, home])); stored.set('chat-a', chat('chat-a')); });
  afterEach(() => { api.accounts.mockReset().mockImplementation(async () => ok(accounts)); });

  // THE regression: an account added while the app ran was not searched until the next start.
  it('searches a new one at once when all were chosen, and keeps what is typed', async () => {
    const view = render(withKey('work home')); await settle();
    expect(scope(view)).toBe('All accounts (2)');
    typeInto(view.find('#inbox-assistant-question'), 'Half a question');
    api.accounts.mockImplementation(async () => ok([accounts[0]!, home, shop]));
    view.rerender(withKey('work home shop')); await settle();
    expect(scope(view)).toBe('All accounts (3)');
    expect((view.find('#inbox-assistant-question') as HTMLTextAreaElement).value).toBe('Half a question');
    expect(view.find('h1')?.textContent).toBe('Original conversation');
  });

  // Breaks: somebody who searches one account has the new one searched too, unasked; or a removed one is still offered.
  it('leaves a choice of some of them as it is', async () => {
    stored.set('chat-a', chat('chat-a', [{ ...savedChange('trash', 'applied'), accountIds: ['work'] }]));
    const view = render(withKey('work home')); await settle();
    const before = scope(view);
    api.accounts.mockImplementation(async () => ok([accounts[0]!, home, shop]));
    view.rerender(withKey('work home shop')); await settle();
    expect(before).toBe('1 of 2 accounts');
    expect(scope(view)).toBe('1 of 3 accounts');
    api.accounts.mockImplementation(async () => ok([accounts[0]!, shop]));
    view.rerender(withKey('work shop')); await settle();
    expect(scope(view)).toBe('1 of 2 accounts');
  });

  // Breaks: an account added while the chat was closed is missing when it is opened; or a failed reading takes all away.
  it('asks when it comes on screen, and a reading that fails changes nothing', async () => {
    const view = render(withKey('work home')); await settle();
    view.rerender(withKey('work home', false)); await settle();
    api.accounts.mockImplementation(async () => { throw new Error('ipc closed'); });
    view.rerender(withKey('work home')); await settle();
    expect(scope(view)).toBe('All accounts (2)');
    view.rerender(withKey('work home shop', false)); await settle();
    api.accounts.mockImplementation(async () => ok([accounts[0]!, home, shop]));
    expect(scope(view)).toBe('All accounts (2)');
    view.rerender(withKey('work home shop')); await settle();
    expect(scope(view)).toBe('All accounts (3)');
  });
});

describe('Inbox Agent workspace state', () => {
  // Breaks: the cards of yesterday look new to the window around the chat.
  it('says when its chats are read, and that they are not when that failed', async () => {
    const view = await mount();
    expect(state.mock.calls[0]![0].loaded).toBe(false);
    expect(latest().loaded).toBe(true);
    view.unmount();
    api.chats.mockRejectedValueOnce(new Error('ipc closed'));
    await mount();
    expect(latest().loaded).toBe(false);
  });

  // Breaks: a change waits for approval, the user goes on to their mail, nothing outside
  // the agent says so, and the card expires unseen half an hour later.
  it('says that a card waits, in this chat and from another one, until it expires', async () => {
    vi.useFakeTimers();
    try {
      stored.set('chat-a', { ...stored.get('chat-a')!, waitingApproval: { id: 'set-a', until: Date.now() + 60_000 } });
      const view = await mount();
      expect(latest()).toMatchObject({ chatId: 'chat-a', title: 'Original conversation', running: false, attentionId: 'set-a', status: 'Awaiting your approval' });
      // Another chat on screen: main's list says that the first one still waits, and one click opens it.
      fire(view.byLabel('Open conversation: Other conversation'), 'click'); await settle();
      expect(view.find('h1')?.textContent).toBe('Other conversation');
      expect(latest()).toMatchObject({ chatId: 'chat-a', title: 'Original conversation', attentionId: 'set-a', status: 'Awaiting your approval' });
      const waiting = view.byLabel('Approvals in other conversations')!;
      expect(waiting.textContent).toContain('Original conversation · Awaiting your approval');
      fire(waiting.querySelector('button'), 'click'); await settle();
      expect(view.find('h1')?.textContent).toBe('Original conversation');
      // The time to approve it runs out while the user reads mail.
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      expect(latest()).toMatchObject({ chatId: 'chat-a', attentionId: null, status: 'Ready' });
    } finally { vi.useRealTimers(); }
  });

  // Breaks: beside an open email the conversation's name disappears behind the buttons,
  // because the header neither wraps nor keeps room for it.
  it('lets the full header wrap and keeps room for the title', async () => {
    const view = await mount();
    const title = view.find('h1')!;
    expect(title.closest('header')!.className).toContain('flex-wrap');
    expect(title.closest('.flex-1')!.className).toContain('min-w-40');
  });

  // Breaks: a card that expired, or one the user has decided, goes on asking for attention.
  it.each(['expired', 'applied', 'cancelled'] as const)('asks for no attention for a card that is %s', async status => {
    stored.set('chat-a', chat('chat-a', [savedChange('trash', status)]));
    await mount();
    expect(latest()).toMatchObject({ chatId: 'chat-a', running: false, attentionId: null, status: 'Ready' });
    expect(state.mock.calls.every(([value]) => !value.attentionId)).toBe(true);
  });

  // Breaks: the workspace reports a confirmation that is no longer open instead of the
  // card, or a repeated click opens a second Trash dialog.
  it('reports the live Trash confirmation and the waiting card again after cancellation', async () => {
    const first = deferred<boolean>();
    confirm.mockReturnValueOnce(first.promise);
    const view = await mount();
    fire(textButton(view, 'Approve selected'), 'click');
    const attention = latest().attentionId;
    expect(attention).toEqual(expect.any(String));
    expect(latest()).toMatchObject({ chatId: 'chat-a', title: 'Original conversation', running: false, requestId: null, status: 'Awaiting your approval' });
    fire(textButton(view, 'Approve selected'), 'click');
    expect(confirm).toHaveBeenCalledOnce();
    expect(latest().attentionId).toBe(attention);
    await act(async () => first.resolve(false)); await settle();
    expect(latest()).toMatchObject({ running: false, attentionId: 'set-a', status: 'Awaiting your approval' });
    expect(api.changeSet).not.toHaveBeenCalled();

    const second = deferred<boolean>();
    confirm.mockReturnValueOnce(second.promise);
    fire(textButton(view, 'Approve selected'), 'click');
    expect(latest().attentionId).toEqual(expect.any(String));
    expect(latest().attentionId).not.toBe(attention);
    await act(async () => second.resolve(false));
  });

  // Breaks: a confirmation opened in one chat is reported under another, or
  // confirming it after switching chats changes mail from the wrong conversation.
  it('keeps a pending approval attached to its original conversation when another chat opens', async () => {
    const decision = deferred<boolean>();
    confirm.mockReturnValueOnce(decision.promise);
    const view = await mount();
    fire(textButton(view, 'Approve selected'), 'click');
    const attention = latest().attentionId;
    fire(view.byLabel('Open conversation: Other conversation'), 'click'); await settle();
    expect(view.find('h1')?.textContent).toBe('Other conversation');
    expect(latest()).toMatchObject({ chatId: 'chat-a', title: 'Original conversation', attentionId: attention, status: 'Awaiting your approval' });
    await act(async () => decision.resolve(true)); await settle();
    expect(latest()).toMatchObject({ chatId: 'chat-b', title: 'Other conversation', running: false, attentionId: null, status: 'Ready' });
    expect(api.changeSet).not.toHaveBeenCalled();
  });

  // Breaks: an unrelated confirmation that replaced the Trash dialog leaves the
  // agent reporting that dialog, or approving it moves the agent's mail.
  it('goes back to the waiting card if an unrelated app confirmation replaces its dialog', async () => {
    const service = await vi.importActual<typeof import('../../../../../src/store/confirm-service')>('../../../../../src/store/confirm-service');
    confirm.mockImplementationOnce(service.requestConfirm);
    const view = await mount();
    fire(textButton(view, 'Approve selected'), 'click');
    expect(latest()).toMatchObject({ attentionId: expect.any(String), status: 'Awaiting your approval' });
    let unrelated!: Promise<boolean>;
    await act(async () => { unrelated = service.requestConfirm({ title: 'Delete event?', message: 'Unrelated calendar confirmation.' }); });
    await settle();
    expect(service.useConfirmStore.getState().current?.title).toBe('Delete event?');
    expect(latest()).toMatchObject({ running: false, attentionId: 'set-a', status: 'Awaiting your approval' });
    expect(api.changeSet).not.toHaveBeenCalled();
    service.useConfirmStore.getState().resolve(true);
    await expect(unrelated).resolves.toBe(true);
    expect(api.changeSet).not.toHaveBeenCalled();
  });

  // Breaks: the protected-email confirmation still reports attention while the
  // approved change runs, so the workspace shows both at once.
  it('clears override approval attention before the approved mail action runs', async () => {
    stored.set('chat-a', chat('chat-a', [savedChange('mark_read')]));
    const decision = deferred<boolean>();
    const action = deferred<InboxAssistantResult<InboxAssistantExchange>>();
    confirm.mockReturnValueOnce(decision.promise);
    api.changeSet.mockReturnValueOnce(action.promise);
    const view = await mount();
    selectReport(view);
    fire(textButton(view, 'Approve'), 'click');
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Include protected emails?' }));
    expect(latest()).toMatchObject({ running: false, attentionId: expect.any(String), status: 'Awaiting your approval' });
    await act(async () => decision.resolve(true)); await settle();
    expect(api.changeSet).toHaveBeenCalledOnce();
    expect(latest()).toMatchObject({ running: true, attentionId: null, status: 'Mark 2 emails read' });
    await act(async () => action.resolve(ok(savedChange('mark_read', 'applied')))); await settle();
    expect(latest()).toMatchObject({ running: false, attentionId: null, status: 'Ready' });
  });

  // Breaks: the workspace reports the idle chat the user is looking at instead
  // of the chat whose question is still running in the background.
  it('reports the actual background run identity instead of the selected idle chat', async () => {
    const answer = deferred<InboxAssistantResult<InboxAssistantExchange>>();
    api.ask.mockReturnValueOnce(answer.promise);
    const view = await mount();
    typeInto(view.find('#inbox-assistant-question'), 'Find the current quote');
    fire(view.byLabel('Ask Inbox Agent'), 'click'); await settle();
    const request = api.ask.mock.calls[0]![0];
    fire(view.byLabel('Open conversation: Other conversation'), 'click'); await settle();
    expect(view.find('h1')?.textContent).toBe('Other conversation');
    expect(latest()).toMatchObject({ chatId: 'chat-a', title: 'Original conversation', requestId: request.requestId, running: true, attentionId: null, status: '1 chat working in background' });
    await act(async () => answer.resolve(ok({ ...savedChange(), requestId: request.requestId }))); await settle();
    expect(latest()).toMatchObject({ chatId: 'chat-b', title: 'Other conversation', requestId: null, running: false, attentionId: null, status: 'Ready', ended: 'Answer ready' });
  });

  // Breaks: the button of the closed panel says "Answer ready" for a request that failed or was
  // stopped, because the chat is read again and is "Ready" a moment later.
  it('reports how work ended, also when it failed, was stopped or ended in another chat', async () => {
    const view = await mount();
    const question = async (text: string) => {
      typeInto(view.find('#inbox-assistant-question'), text);
      fire(view.byLabel('Ask Inbox Agent'), 'click'); await settle();
      return api.ask.mock.calls.at(-1)![0].requestId;
    };
    const saved = (requestId: string, status: InboxAssistantExchange['status']) => {
      stored.set('chat-a', chat('chat-a', [{ ...savedChange('trash', 'cancelled'), id: requestId, requestId, status }]));
    };
    expect(latest().ended).toBeNull();
    // Main refuses, and the saved exchange is read back.
    api.ask.mockImplementationOnce(async request => { saved(request.requestId, 'failed'); return { success: false, error: 'The AI provider rejected your API key.' }; });
    await question('Which mails are new?'); await settle();
    expect(latest()).toMatchObject({ running: false, status: 'Ready', ended: 'Request failed' });
    // The answer itself says that it failed.
    api.ask.mockImplementationOnce(async request => ok({ ...savedChange('trash', 'cancelled'), requestId: request.requestId, status: 'failed' }));
    await question('And now?'); await settle();
    expect(latest()).toMatchObject({ running: false, ended: 'Request failed' });
    // Stopped by the user; and new work forgets the old end.
    const answer = deferred<InboxAssistantResult<InboxAssistantExchange>>();
    api.ask.mockReturnValueOnce(answer.promise);
    const stopped = await question('Find the current quote');
    expect(latest()).toMatchObject({ running: true, ended: null });
    api.cancel.mockResolvedValueOnce(ok({ requestId: stopped }));
    fire(view.byLabel('Stop answering'), 'click'); await settle();
    expect(latest()).toMatchObject({ running: false, ended: 'Stopped' });
    await act(async () => answer.resolve({ success: false, error: 'Search cancelled.' })); await settle();
    expect(latest().ended).toBe('Stopped');
    // It fails while another chat is on screen.
    const late = deferred<InboxAssistantResult<InboxAssistantExchange>>();
    api.ask.mockReturnValueOnce(late.promise);
    await question('Find it again');
    fire(view.byLabel('Open conversation: Other conversation'), 'click'); await settle();
    await act(async () => late.resolve({ success: false, error: 'offline' })); await settle();
    expect(latest()).toMatchObject({ chatId: 'chat-b', running: false, ended: 'Request failed' });
  });

  // Breaks: a decision or a draft that is done, or failed, is called an answer.
  it('names the end of a decision by what it was', async () => {
    const view = await mount();
    const decide = async () => { fire(textButton(view, 'Cancel'), 'click'); await settle(); };
    expect(latest()).toMatchObject({ attentionId: 'set-a', waiting: 'set-a', ended: null });
    api.changeSet.mockResolvedValueOnce({ success: false, error: 'Could not change these emails.' });
    await decide();
    expect(latest().ended).toBe('Request failed');
    await decide();
    expect(latest().ended).toBe('Done');
  });

  // Breaks: a card left in another chat counts as new when work ends, and the panel comes back.
  it('reports the waiting cards of other chats, also while one of them works', async () => {
    stored.set('chat-b', { ...chat('chat-b'), waitingApproval: { id: 'set-b', until: Date.now() + 60_000 } });
    api.ask.mockReturnValueOnce(deferred<InboxAssistantResult<InboxAssistantExchange>>().promise);
    const view = await mount();
    expect(latest().waiting).toBe('set-a set-b');
    typeInto(view.find('#inbox-assistant-question'), 'Find the current quote');
    fire(view.byLabel('Ask Inbox Agent'), 'click'); await settle();
    expect(latest()).toMatchObject({ running: true, attentionId: null, waiting: 'set-a set-b' });
  });
});
