// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AiMarkedReadList } from '../../../../../src/components/agent/AiMarkedReadList';
import { cleanup, fire, render } from '../../../../helpers/render';

// "Show the N mails AI marked as read" on the AI dashboard: the user's only way to
// check what automatic mark-as-read took out of their unread mail.

const email = (id: string, over: Record<string, unknown> = {}) => ({ id, subject: `Subject ${id}`, fromName: 'Newsletter', fromAddress: 'news@example.test', markedAt: 1, ...over });
const listAiMarkedRead = vi.fn();
const markRead = vi.fn();
const settle = () => act(async () => { await Promise.resolve(); });
const buttonNamed = (view: ReturnType<typeof render>, text: string) => view.all('button').find((b) => (b.textContent + (b.getAttribute('aria-label') ?? '')).includes(text))!;

beforeEach(() => {
  listAiMarkedRead.mockReset().mockResolvedValue({ success: true, data: { total: 2, emails: [email('a'), email('b', { subject: '', fromName: '' })] } });
  markRead.mockReset().mockResolvedValue({ success: true });
  vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: { agent: { listAiMarkedRead }, emails: { markRead } } }));
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('AiMarkedReadList', () => {
  // Breaks: the user cannot open the mail the AI marked as read, or bring it back to unread.
  it('shows the mails, opens one, and marks one unread', async () => {
    const onOpen = vi.fn();
    const view = render(<AiMarkedReadList refreshKey={0} onOpen={onOpen} />);
    await settle();
    expect(view.container.textContent).toContain('Show the 2 mails AI marked as read');
    expect(view.container.textContent).not.toContain('Subject a');
    fire(buttonNamed(view, 'Show the 2 mails'), 'click');
    expect(view.container.textContent).toContain('Subject a');
    expect(view.container.textContent).toContain('news@example.test(no subject)');
    fire(buttonNamed(view, 'Subject a'), 'click');
    expect(onOpen.mock.calls).toEqual([['a']]);

    fire(buttonNamed(view, 'Mark as unread: Subject a'), 'click');
    await settle();
    expect(markRead.mock.calls).toEqual([['a', false]]);
    expect(view.container.textContent).toContain('Hide the 1 mail AI marked as read');
    expect(view.container.textContent).not.toContain('Subject a');
  });

  // Breaks: a mail that is still read disappears from the list, so the user believes it is unread again.
  it('keeps a mail that could not be marked unread', async () => {
    const view = render(<AiMarkedReadList refreshKey={0} />);
    await settle();
    fire(buttonNamed(view, 'Show the 2 mails'), 'click');
    markRead.mockResolvedValueOnce({ success: false });
    fire(buttonNamed(view, 'Mark as unread: Subject a'), 'click');
    await settle();
    markRead.mockRejectedValueOnce(new Error('gone'));
    fire(buttonNamed(view, 'Mark as unread: Subject a'), 'click');
    await settle();
    expect(view.container.textContent).toContain('Subject a');
  });

  // Breaks: "0 mails" clutter for everybody who never switched it on, or a failed read shown as an answer.
  it('shows nothing when there is nothing, or when the list cannot be read', async () => {
    for (const answer of [{ success: true, data: { total: 0, emails: [] } }, { success: false, error: 'x' }]) {
      listAiMarkedRead.mockResolvedValueOnce(answer);
      const view = render(<AiMarkedReadList refreshKey={0} />);
      await settle();
      expect(view.container.textContent).toBe('');
      cleanup();
    }
    listAiMarkedRead.mockRejectedValueOnce(new Error('no handler'));
    const view = render(<AiMarkedReadList refreshKey={0} />);
    await settle();
    expect(view.container.textContent).toBe('');
  });

  // Breaks: with hundreds of marked mails the user takes the shown page for all of them.
  it('says when only the newest are shown', async () => {
    listAiMarkedRead.mockResolvedValueOnce({ success: true, data: { total: 900, emails: [email('a')] } });
    const view = render(<AiMarkedReadList refreshKey={0} />);
    await settle();
    fire(buttonNamed(view, 'Show the 900 mails'), 'click');
    expect(view.container.textContent).toContain('The newest 1 are shown.');
  });
});
