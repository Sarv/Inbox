// @vitest-environment happy-dom
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AssistantWorkspace } from '../../../../../src/components/assistant/AssistantWorkspace';
import type { AssistantReveal, InboxAssistantViewState } from '../../../../../src/components/assistant/InboxAssistant';
import { act, cleanup, fire, render, settle, typeInto } from '../../../../helpers/render';

const mounted = vi.fn(); const unmounted = vi.fn();
let report: (state: InboxAssistantViewState) => void;
let revealed: AssistantReveal | null;
const running: InboxAssistantViewState = { chatId: 'test-chat', title: 'TCS quote', requestId: 'request-1', running: true, status: 'Reading original emails' };
function Probe({ onStateChange, reveal }: { onStateChange: typeof report; reveal: AssistantReveal | null }) {
  report = onStateChange;
  revealed = reveal;
  const [draft, setDraft] = useState('');
  useEffect(() => { mounted(); return () => { unmounted(); }; }, []);
  return <input aria-label="Retained draft" value={draft} onChange={event => setDraft(event.target.value)} />;
}
function harness(section: string, options: { onFocusChange?: (focused: boolean) => void; onOpenInbox?: () => void; onOpenAssistant?: () => void } = {}) {
  return <AssistantWorkspace section={section} onOpenInbox={options.onOpenInbox ?? (() => {})} onOpenAssistant={options.onOpenAssistant ?? (() => {})} onFocusChange={options.onFocusChange}
    renderAssistant={props => <Probe onStateChange={props.onStateChange} reveal={props.reveal} />}><p>Underlying Inbox</p></AssistantWorkspace>;
}
function resize(width: number, height = 900) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  act(() => { window.dispatchEvent(new Event('resize')); });
}
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); resize(1440); });
afterEach(cleanup);

describe('persistent Inbox and AI workspace', () => {
  it('does not load the assistant until first visited, then keeps its draft mounted after leaving', async () => {
    const view = render(harness('mail')); await settle();
    expect(mounted).not.toHaveBeenCalled();
    view.rerender(harness('assistant')); await settle();
    const input = view.byLabel('Retained draft'); typeInto(input, 'Keep this draft');
    view.rerender(harness('contacts')); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('hidden');
    expect(view.find('.assistant-launcher')).toBeNull();
    expect(view.byLabel('Retained draft')).toBe(input);
    view.rerender(harness('assistant')); await settle();
    expect((view.byLabel('Retained draft') as HTMLInputElement).value).toBe('Keep this draft');
    expect(mounted).toHaveBeenCalledTimes(1); expect(unmounted).not.toHaveBeenCalled();
  });

  // Breaks: the user closes the panel while the agent works and never hears that the answer
  // came. Changed on purpose: the chip used to go with the work, now it turns into a note.
  it('shows minimized work while running, then that the answer is there until it is opened', async () => {
    const view = render(harness('assistant')); await settle();
    act(() => report(running)); view.rerender(harness('mail')); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    act(() => report({ ...running, status: 'Checking attachments' })); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('hidden');
    expect(view.byLabel('Show running AI chat')?.textContent).toContain('Checking attachments');
    // The chat on screen inside may be another one by now: the note names the one that worked.
    act(() => report({ ...running, title: 'Another chat', running: false, requestId: null, status: 'Ready', ended: 'Answer ready' })); await settle();
    expect(view.byLabel('Show AI answer')?.textContent).toBe('TCS quoteAnswer ready');
    view.rerender(harness('contacts')); await settle();
    expect(view.byLabel('Show AI answer')).not.toBeNull();
    fire(view.byLabel('Show AI answer'), 'click'); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    expect(view.find('.assistant-launcher')).toBeNull();
    act(() => report({ ...running, requestId: 'request-2' })); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    // The chat is read again after a failure and says "Ready": the note says how the work ended.
    act(() => report({ ...running, running: false, requestId: null, status: 'Ready', ended: 'Request failed' })); await settle();
    expect(view.byLabel('Show AI answer')?.textContent).toBe('TCS quoteRequest failed');
    act(() => report({ ...running, requestId: 'request-3' })); await settle();
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    act(() => report({ ...running, running: false, requestId: null, status: 'Ready', ended: null })); await settle();
    expect(view.byLabel('Show AI answer')?.textContent).toBe('TCS quoteFinished');
    expect(mounted).toHaveBeenCalledTimes(1); expect(unmounted).not.toHaveBeenCalled();
  });

  it('retains one child through float, split, hidden and full views and saves the split preference', async () => {
    const openInbox = vi.fn(); const view = render(harness('assistant', { onOpenInbox: openInbox })); await settle();
    const input = view.byLabel('Retained draft'); typeInto(input, 'Same conversation');
    fire(view.byLabel('Inbox + AI split view'), 'click'); await settle();
    expect(openInbox).toHaveBeenCalledOnce();
    view.rerender(harness('mail')); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('split');
    expect(localStorage.getItem('sarvinbox-assistant-workspace')).toBe('split');
    fire(view.byLabel('Float AI chat'), 'click'); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    expect(view.find('[data-assistant-workspace]')?.getAttribute('inert')).not.toBeNull();
    expect(view.find('.assistant-launcher')).toBeNull();
    view.rerender(harness('assistant')); await settle();
    expect(view.byLabel('Retained draft')).toBe(input);
    expect(mounted).toHaveBeenCalledTimes(1); expect(unmounted).not.toHaveBeenCalled();
  });

  // Breaks: the answer, or "Applied" with its Undo, disappears the moment it is there. Changed
  // on purpose: the panel used to close by itself when the work ended.
  it.each(['Ready', 'Stopped', 'Request failed'])('keeps the panel that opened by itself when work ends with %s, until it is closed', async status => {
    const view = render(harness('assistant')); await settle();
    act(() => report(running)); view.rerender(harness('mail')); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    act(() => report({ ...running, running: false, requestId: null, status })); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    view.rerender(harness('calendar')); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('hidden');
    expect(view.find('.assistant-launcher')).toBeNull();
    expect(unmounted).not.toHaveBeenCalled();
  });

  // Breaks: a panel nobody asked for lies over every list again after the user has read the
  // answer in the full chat.
  it('does not bring back a panel that opened by itself after a visit to the full chat', async () => {
    const view = render(harness('assistant')); await settle();
    act(() => report(running)); view.rerender(harness('mail')); await settle();
    act(() => report({ ...running, running: false, requestId: null, status: 'Ready' })); await settle();
    view.rerender(harness('assistant')); await settle();
    view.rerender(harness('mail')); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('hidden');
    act(() => report({ ...running, requestId: 'request-2' })); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
  });

  it('shows a genuine pending approval, does not repeatedly reopen it, and clears it after resolution', async () => {
    const approval: InboxAssistantViewState = { ...running, running: false, requestId: null, attentionId: 'review-approval-1', status: 'Awaiting your approval' };
    const view = render(harness('assistant')); await settle();
    view.rerender(harness('mail')); await settle();
    act(() => report(approval)); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    expect(view.byLabel('Show AI approval')?.textContent).toContain('Awaiting your approval');
    view.rerender(harness('contacts')); act(() => report({ ...approval })); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('hidden');
    act(() => report({ ...approval, attentionId: null, status: 'Ready' })); await settle();
    expect(view.find('.assistant-launcher')).toBeNull();
    act(() => report({ ...approval, attentionId: 'review-approval-2' })); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
  });

  // Breaks: whoever closed the panel gets it over their mail again each time work ends, because
  // some chat still holds a card they left for later, and the button speaks of that card
  // instead of the answer they wait for.
  it('stays closed when work ends while an old card waits, and opens for a new card', async () => {
    const old = { attentionId: 'old', waiting: 'old older' };
    const idle: InboxAssistantViewState = { ...running, running: false, requestId: null, status: 'Awaiting your approval', ended: null, ...old };
    const work: InboxAssistantViewState = { ...running, attentionId: null, waiting: 'old older' };
    const layout = () => view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout');
    const view = render(harness('assistant')); await settle();
    act(() => report(idle)); act(() => report(work)); await settle();
    view.rerender(harness('mail')); await settle();
    expect(layout()).toBe('pip');
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    act(() => report({ ...idle, ended: 'Answer ready' })); await settle();
    expect(layout()).toBe('hidden');
    expect(view.byLabel('Show AI answer')?.textContent).toBe('TCS quoteAnswer ready');
    // The first card is decided or expires, and another old one is named: still nothing new.
    act(() => report({ ...idle, attentionId: 'older', waiting: 'older' })); await settle();
    expect(layout()).toBe('hidden');
    // Opened and closed again: now only the card is left to tell of.
    fire(view.byLabel('Show AI answer'), 'click'); await settle();
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    expect(view.byLabel('Show AI approval')?.textContent).toBe('TCS quoteAwaiting your approval');
    // Work that prepares a card of its own brings the panel back.
    act(() => report({ ...work, requestId: 'request-2' })); await settle();
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    act(() => report({ ...idle, attentionId: 'older', waiting: 'older brand-new', ended: 'Answer ready' })); await settle();
    expect(layout()).toBe('pip');
  });

  // Breaks: the panel the user closed is back over AI > Email Agent after a look at the full
  // chat, and a click meant for a switch there lands in it.
  it('stays closed after a visit to the full chat, for a card and for work the user closed it on', async () => {
    const card: InboxAssistantViewState = { ...running, running: false, requestId: null, status: 'Awaiting your approval', attentionId: 'card', waiting: 'card' };
    const layout = () => view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout');
    const visit = async () => { for (const section of ['assistant', 'ai']) { view.rerender(harness(section)); await settle(); } };
    const view = render(harness('assistant')); await settle();
    act(() => report({ ...running, attentionId: null, waiting: '' })); act(() => report(card)); await settle();
    view.rerender(harness('mail')); await settle();
    expect(layout()).toBe('pip');
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    await visit();
    expect(layout()).toBe('hidden');
    // A new card opens it; so does new work begun in the full chat, also when it goes on there.
    act(() => report({ ...card, waiting: 'card second' })); await settle();
    expect(layout()).toBe('pip');
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    view.rerender(harness('assistant')); await settle();
    act(() => report({ ...running, requestId: 'request-2', waiting: 'card second' })); await settle();
    view.rerender(harness('mail')); await settle();
    expect(layout()).toBe('pip');
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    await visit();
    expect(layout()).toBe('hidden');
    expect(view.byLabel('Show running AI chat')).not.toBeNull();
  });

  // Breaks: the panel the user opened beside their mail is gone after a look at the full chat.
  it('is back after the full chat when the user opened it', async () => {
    const view = render(harness('assistant')); await settle();
    fire(view.byLabel('Float AI chat'), 'click');
    for (const section of ['mail', 'assistant', 'mail']) { view.rerender(harness(section)); await settle(); }
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
  });

  // Breaks: after every start of the app, a card left waiting yesterday opens the panel over the mail.
  it('opens nothing for the cards that waited when the chats were read, only for one that is new', async () => {
    const old: InboxAssistantViewState = { ...running, running: false, requestId: null, attentionId: 'old', waiting: 'old', status: 'Awaiting your approval', loaded: false };
    const layout = () => view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout');
    const view = render(harness('assistant')); await settle();
    view.rerender(harness('mail')); await settle();
    // While the chats are being read nobody can tell yet which cards are new.
    act(() => report(old)); await settle();
    expect([layout(), view.find('.assistant-launcher')]).toEqual(['hidden', null]);
    act(() => report({ ...old, loaded: true })); await settle();
    expect(layout()).toBe('hidden');
    expect(view.byLabel('Show AI approval')?.textContent).toContain('Awaiting your approval');
    act(() => report({ ...old, loaded: true, waiting: 'old new' })); await settle();
    expect(layout()).toBe('pip');
  });

  // Breaks: "Awaiting your approval" opens the panel at whatever chat was open there, and the card is nowhere to be seen.
  it('leads from the line to the chat it names, and to the card in it', async () => {
    const card: InboxAssistantViewState = { ...running, chatId: 'card-chat', running: false, requestId: null, attentionId: 'card-1', waiting: 'card-1', status: 'Awaiting your approval', loaded: true };
    const view = render(harness('assistant')); await settle();
    view.rerender(harness('mail')); await settle();
    act(() => report(card)); await settle();
    expect(revealed).toBeNull();
    fire(view.byLabel('Show AI approval'), 'click'); await settle();
    expect(revealed).toEqual({ turn: 1, chatId: 'card-chat', cardId: 'card-1' });
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    fire(view.byLabel('Show AI approval'), 'click'); await settle();
    expect(revealed).toEqual({ turn: 2, chatId: 'card-chat', cardId: 'card-1' });
    // Work: the chat it runs in, and once it has ended the chat it ran in, whichever is on screen inside by then.
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    act(() => report({ ...running, loaded: true })); await settle();
    // The panel opened by itself, for that chat.
    expect(revealed).toEqual({ turn: 3, chatId: 'test-chat', cardId: null });
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    fire(view.byLabel('Show running AI chat'), 'click'); await settle();
    expect(revealed).toEqual({ turn: 4, chatId: 'test-chat', cardId: null });
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    act(() => report({ ...card, attentionId: null, waiting: '', chatId: 'another', title: 'Another', ended: 'Answer ready' })); await settle();
    fire(view.byLabel('Show AI answer'), 'click'); await settle();
    expect(revealed).toEqual({ turn: 5, chatId: 'test-chat', cardId: null });
  });
  // Breaks: the panel opens over the mail because a change waits for an answer, and shows the Overview.
  it('opens by itself at the chat and the card it opens for, and leaves an open panel where it is', async () => {
    const idle: InboxAssistantViewState = { ...running, running: false, requestId: null, loaded: true };
    const card: InboxAssistantViewState = { ...idle, chatId: 'card-chat', attentionId: 'card-1', waiting: 'card-1' };
    const layout = () => view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout');
    const view = render(harness('assistant')); await settle();
    act(() => report(idle)); await settle();
    // Seen as it came in the full view, where the user then went on to something else.
    act(() => report(card)); await settle();
    expect(revealed).toBeNull();
    view.rerender(harness('mail')); await settle();
    expect([layout(), revealed]).toEqual(['pip', { turn: 1, chatId: 'card-chat', cardId: 'card-1' }]);
    // The panel is open: a card of another chat does not take the user's own away.
    act(() => report({ ...card, chatId: 'other-chat', attentionId: 'card-2', waiting: 'card-1 card-2' })); await settle();
    expect([layout(), revealed!.turn]).toEqual(['pip', 1]);
    // Closed, and then something new in it.
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    act(() => report({ ...card, chatId: 'third-chat', attentionId: 'card-3', waiting: 'card-1 card-2 card-3' })); await settle();
    expect([layout(), revealed]).toEqual(['pip', { turn: 2, chatId: 'third-chat', cardId: 'card-3' }]);
  });

  // Breaks: the line lies on the last rows of the list, on Forward in an open mail or on the Save of an event, and stays there.
  it('gives the line a place of its own, and puts it away until there is something new', async () => {
    const card: InboxAssistantViewState = { ...running, running: false, requestId: null, attentionId: 'one', waiting: 'one', status: 'Awaiting your approval', loaded: true };
    const view = render(harness('assistant')); await settle();
    view.rerender(harness('mail')); await settle();
    const line = () => view.find('.assistant-launcher');
    const away = async () => { fire(view.byLabel('Put this line away'), 'click'); await settle(); };
    act(() => report(card)); await settle();
    const outer = view.find('[data-assistant-layout]')!;
    expect([line()!.parentElement, outer.classList.contains('flex-col'), /\b(?:fixed|absolute)\b/.test(line()!.className), line()!.contains(view.all('p').find(p => p.textContent === 'Underlying Inbox')!)]).toEqual([outer, true, false, false]);
    await away();
    expect(line()).toBeNull();
    act(() => report({ ...card, title: 'Renamed' })); await settle();
    expect(line()).toBeNull();
    act(() => report({ ...card, attentionId: 'one', waiting: 'one two' })); await settle(); // a new card opens the panel
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    expect(line()).not.toBeNull();
    await away();
    act(() => report({ ...running, loaded: true })); await settle();
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    await away();
    expect(line()).toBeNull();
    // Put away while it ran: that the answer has come is news.
    act(() => report({ ...card, attentionId: 'one', waiting: 'one two', ended: 'Answer ready' })); await settle();
    expect(view.byLabel('Show AI answer')).not.toBeNull();
    await away();
    expect(line()).toBeNull();
  });

  // Breaks: with two chats at work, the end of the first brings a closed panel back.
  it('stays closed when one of two chats at work ends', async () => {
    const view = render(harness('assistant')); await settle();
    act(() => report(running)); view.rerender(harness('mail')); await settle();
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    act(() => report({ ...running, requestId: 'request-2', status: '1 chat working in background' })); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('hidden');
    expect(view.byLabel('Show running AI chat')).not.toBeNull();
  });

  it('keeps an explicitly opened floating view available after work finishes, then fully hides it when closed', async () => {
    const view = render(harness('assistant')); await settle();
    act(() => report(running));
    fire(view.byLabel('Float AI chat'), 'click');
    view.rerender(harness('mail')); await settle();
    act(() => report({ ...running, running: false, requestId: null, status: 'Ready' })); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('hidden');
    expect(view.find('.assistant-launcher')).toBeNull();
    expect(unmounted).not.toHaveBeenCalled();
  });

  it('restores the saved split view and falls back to bounded PiP on narrow windows', async () => {
    localStorage.setItem('sarvinbox-assistant-workspace', 'split');
    const view = render(harness('mail')); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('split');
    resize(600, 500); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    const aside = view.byLabel('Floating Inbox Agent')!;
    expect(parseFloat(aside.style.width)).toBeLessThanOrEqual(576);
    expect(parseFloat(aside.style.height)).toBeLessThanOrEqual(476);
    resize(1440); await settle();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('split');
    expect(mounted).toHaveBeenCalledTimes(1);
  });

  it('supports keyboard resizing with viewport bounds and a keyboard-accessible split separator', async () => {
    localStorage.setItem('sarvinbox-assistant-workspace', 'split');
    const focus = vi.fn(); const view = render(harness('mail', { onFocusChange: focus })); await settle();
    const separator = view.byLabel('Resize Inbox and AI panels')!;
    act(() => { separator.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })); });
    act(() => { window.dispatchEvent(new PointerEvent('pointerup')); });
    expect(document.activeElement).toBe(separator);
    expect(focus).toHaveBeenLastCalledWith(true);
    fire(separator, 'keydown', { key: 'Home' });
    expect(separator.getAttribute('aria-valuenow')).toBe('360');
    fire(separator, 'keydown', { key: 'ArrowLeft' });
    expect(separator.getAttribute('aria-valuenow')).toBe('384');
    fire(separator, 'keydown', { key: 'End' });
    expect(Number(separator.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(800);
    fire(view.byLabel('Float AI chat'), 'click'); await settle();
    const aside = view.byLabel('Floating Inbox Agent')!;
    // The handle is the lower left corner (changed on purpose: at the lower right it covered
    // the action mode, and there is no room to drag to). The right edge stays in place.
    const width = parseFloat(aside.style.width); const right = parseFloat(aside.style.left) + width;
    fire(view.byLabel('Resize floating chat'), 'keydown', { key: 'ArrowLeft' });
    expect(parseFloat(aside.style.width)).toBe(width + 24);
    expect(parseFloat(aside.style.left)).toBe(right - width - 24);
    fire(view.byLabel('Resize floating chat'), 'keydown', { key: 'ArrowRight' });
    expect(parseFloat(aside.style.width)).toBe(width);
    resize(400, 400); await settle();
    fire(view.byLabel('Resize floating chat'), 'keydown', { key: 'ArrowDown' });
    expect(parseFloat(aside.style.height)).toBeLessThanOrEqual(376);
    expect(parseFloat(aside.style.left) + parseFloat(aside.style.width)).toBeLessThanOrEqual(388);
  });

  it('drags PiP within the viewport and releases focus when hidden', async () => {
    const focus = vi.fn(); const view = render(harness('assistant', { onFocusChange: focus })); await settle();
    act(() => report(running)); view.rerender(harness('mail', { onFocusChange: focus })); await settle();
    const aside = view.byLabel('Floating Inbox Agent')!;
    const bar = aside.firstElementChild!;
    act(() => { bar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 500, clientY: 500 })); });
    act(() => { window.dispatchEvent(new PointerEvent('pointermove', { clientX: -5000, clientY: -5000 })); });
    act(() => { window.dispatchEvent(new PointerEvent('pointerup')); });
    expect(parseFloat(aside.style.left)).toBe(12); expect(parseFloat(aside.style.top)).toBe(12);
    act(() => { view.byLabel('Retained draft')!.focus(); });
    expect(focus).toHaveBeenLastCalledWith(true);
    fire(view.byLabel('Hide AI view'), 'click'); await settle();
    expect(focus).toHaveBeenLastCalledWith(false);
    expect(unmounted).not.toHaveBeenCalled();
  });

  // Breaks: the panel jumps or leaves the window when its corner is dragged too far.
  it('resizes from its lower left corner within the window, the right edge in place', async () => {
    const view = render(harness('assistant')); await settle();
    act(() => report(running)); view.rerender(harness('mail')); await settle();
    const aside = view.byLabel('Floating Inbox Agent')!;
    const right = parseFloat(aside.style.left) + parseFloat(aside.style.width);
    const drag = (x: number, y: number) => {
      act(() => { view.byLabel('Resize floating chat')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 500, clientY: 500 })); });
      act(() => { window.dispatchEvent(new PointerEvent('pointermove', { clientX: 500 + x, clientY: 500 + y })); });
      act(() => { window.dispatchEvent(new PointerEvent('pointerup')); });
      return ['left', 'width'].map(side => parseFloat(aside.style[side as 'left' | 'width']));
    };
    expect(drag(-100, 0)).toEqual([right - 600, 600]);
    expect(drag(5000, 0)).toEqual([right - 360, 360]);
    expect(drag(-5000, 0)).toEqual([12, right - 12]);
  });

  it('keeps PiP visible if a guarded full-view navigation is declined', async () => {
    const guarded = vi.fn(); const view = render(harness('assistant', { onOpenAssistant: guarded })); await settle();
    act(() => report(running)); view.rerender(harness('settings', { onOpenAssistant: guarded })); await settle();
    fire(view.byLabel('Open full AI chat'), 'click'); await settle();
    expect(guarded).toHaveBeenCalledOnce();
    expect(view.find('[data-assistant-layout]')?.getAttribute('data-assistant-layout')).toBe('pip');
    expect(unmounted).not.toHaveBeenCalled();
  });
});
