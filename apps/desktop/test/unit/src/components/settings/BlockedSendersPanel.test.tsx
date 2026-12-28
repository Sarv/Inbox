// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reloadTrustedSenders = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../../../../src/utils/trusted-senders', () => ({ reloadTrustedSenders }));

import { BlockedSendersPanel } from '../../../../../src/components/settings/BlockedSendersPanel';
import { useEmailStore } from '../../../../../src/store/email-store';
import { act, cleanup, fire, render, settle, typeInto } from '../../../../helpers/render';

// Settings, Blocked senders. Main refuses to block one of the user's own
// addresses; a refusal nobody sees looks like "it is blocked".

const spammers = { list: vi.fn(), add: vi.fn(), remove: vi.fn() };
beforeEach(() => {
  spammers.list.mockReset().mockResolvedValue({ success: true, data: { spammers: [], total: 0 } });
  spammers.add.mockReset().mockResolvedValue({ success: true });
  reloadTrustedSenders.mockClear();
  vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: { spammers } }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const block = async (address: string) => {
  const view = render(<BlockedSendersPanel />);
  await settle();
  typeInto(view.find('input[type="email"]'), address);
  fire(view.all('button').find((b) => b.textContent?.trim() === 'Block')!, 'click');
  await settle();
  return { view, input: view.find('input[type="email"]') as HTMLInputElement, alert: () => view.find('[role="alert"]')?.textContent };
};

it('says why an address was not blocked, and keeps what was typed', async () => {
  spammers.add.mockResolvedValueOnce({ success: false, error: 'This is one of your own addresses, so it was not blocked.' });
  const { view, input, alert } = await block('me@company.test');
  expect(alert()).toBe('This is one of your own addresses, so it was not blocked.');
  expect(input.value).toBe('me@company.test');
  expect(reloadTrustedSenders).not.toHaveBeenCalled();
  // The next try that works takes the sentence away.
  fire(view.all('button').find((b) => b.textContent?.trim() === 'Block')!, 'click');
  await settle();
  expect(alert()).toBeUndefined();
});

it('says so when the call fails outright, or answers without a reason', async () => {
  spammers.add.mockRejectedValueOnce(new Error('sentinel'));
  expect((await block('x@y.test')).alert()).toBe('Could not block the sender. Try again.');
  cleanup();
  spammers.add.mockResolvedValueOnce({ success: false });
  expect((await block('x@y.test')).alert()).toBe('Could not block the sender. Try again.');
});

// Breaks: the sender's "trusted" shield and remote images stay until a restart.
it('reads the trusted senders again after a block, which ends the trust', async () => {
  const { input } = await block('x@y.test');
  expect(input.value).toBe('');
  expect(reloadTrustedSenders).toHaveBeenCalledOnce();
});

const row = (email: string, over: Record<string, unknown> = {}) => ({
  email, domain: 'y.test', name: null, reason: 'Marked as spam by user', reportedCount: 2, firstReportedAt: 1, lastReportedAt: 1, ...over,
});
const listed = (...rows: unknown[]) => ({ success: true, data: { spammers: rows, total: rows.length } });
const show = async () => { const view = render(<BlockedSendersPanel />); await settle(); return view; };

// Breaks: a sender the user typed in is shown as "Reported 1x", though nobody reported anything.
it('tells a sender blocked by name from one whose mail was reported', async () => {
  spammers.list.mockResolvedValue(listed(
    row('typed@y.test', { reason: 'Manually added in settings', reportedCount: 1 }),
    row('agent@y.test', { reason: 'Blocked by user' }), row('reported@y.test'), row('old@y.test', { reason: null }),
  ));
  const view = await show();
  const said = view.all('.divide-y > div').map((line) => /Blocked by you|Reported \d+x/.exec(line.textContent ?? '')?.[0]);
  expect(said).toEqual(['Blocked by you', 'Blocked by you', 'Reported 2x', 'Reported 2x']);
});

// Breaks: what the page writes for a typed sender is no longer what it recognises as one.
it('blocks a typed sender under the reason it reads back as "Blocked by you"', async () => {
  await block('x@y.test');
  const { reason } = spammers.add.mock.calls[0]![0] as { reason: string };
  cleanup();
  spammers.list.mockResolvedValue(listed(row('x@y.test', { reason, reportedCount: 1 })));
  expect((await show()).container.textContent).toContain('Blocked by you');
});

// Breaks: a list that could not be read says "No blocked senders", so the user blocks
// everybody again, or believes the blocks are gone.
it('does not call an unread list empty, and reads it again on request', async () => {
  for (const [answer, sentence] of [
    [async () => ({ success: false, error: 'Could not load your blocked senders.' }), 'Could not load your blocked senders.'],
    [async () => ({ success: false }), 'Could not load your blocked senders.'],
    [async () => { throw new Error('sentinel'); }, 'Could not load your blocked senders.'],
  ] as const) {
    spammers.list.mockReset().mockImplementationOnce(answer).mockResolvedValue(listed(row('x@y.test')));
    const view = await show();
    expect(view.find('[role="alert"]')?.textContent).toBe(sentence);
    expect(view.container.textContent).not.toContain('No blocked senders');
    fire(view.all('button').find((b) => b.textContent?.trim() === 'Try again')!, 'click');
    await settle();
    expect(view.container.textContent).toContain('x@y.test');
    expect(view.find('[role="alert"]')).toBeNull();
    cleanup();
  }
});

// Breaks: "Unblock" is confirmed, the sender stays blocked, and nothing says so.
it('says that a sender was not unblocked', async () => {
  spammers.list.mockResolvedValue(listed(row('x@y.test')));
  for (const [answer, sentence] of [
    [async () => ({ success: false, error: 'Could not unblock the sender.' }), 'Could not unblock the sender.'],
    [async () => ({ success: false }), 'Could not unblock the sender. Try again.'],
    [async () => { throw new Error('sentinel'); }, 'Could not unblock the sender. Try again.'],
  ] as const) {
    spammers.remove.mockReset().mockImplementationOnce(answer);
    const view = await show();
    fire(view.byLabel('Unblock sender'), 'click');
    await settle();
    fire(view.all('button').find((b) => b.textContent?.trim() === 'Unblock')!, 'click');
    await settle();
    expect(view.find('[role="alert"]')?.textContent).toBe(sentence);
    expect(view.container.textContent).toContain('x@y.test');
    cleanup();
  }
});

describe('whose list it is', () => {
  const account = (id: string) => ({ id, email: `me@${id}.test`, imapConfig: {}, smtpConfig: null, smtpConfigured: false }) as never;
  const open = (id: string | null) => act(() => { useEmailStore.setState({ accounts: [account('a'), account('b')], activeAccountId: id }); });
  const heading = (view: Awaited<ReturnType<typeof show>>) => view.find('h3')?.textContent;
  afterEach(() => open(null));

  // Breaks: a sender reported in another account's mail "is not there", and nothing says that this is not their list.
  it('names the account, and says that each has its own', async () => {
    open('a');
    const view = await show();
    expect(heading(view)).toBe('Blocked senders — me@a.test');
    expect(view.container.textContent).toContain('Each account has its own list.');
    // What a report no longer does (see spam-verdict-actions): the page must not promise it.
    expect(view.container.textContent).toContain('unless the email was forged in the name of someone you know');
    open(null); expect(heading(view)).toBe('Blocked senders ');
  });

  // Breaks: after a switch the last account's senders stand under this one's name, and Unblock acts on the wrong account.
  it('follows the account that is open, from its first page', async () => {
    open('a');
    spammers.list.mockResolvedValue({ success: true, data: { spammers: [row('one@y.test')], total: 45 } });
    const view = await show();
    fire(view.byLabel('Next page'), 'click'); await settle();
    expect(spammers.list).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 20 }));
    spammers.list.mockResolvedValue(listed(row('two@y.test')));
    open('b'); await settle();
    expect(heading(view)).toBe('Blocked senders — me@b.test');
    expect(spammers.list).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 }));
    expect(view.container.textContent).toContain('two@y.test');
    expect(view.container.textContent).not.toContain('one@y.test');
  });

  // Breaks: a slow answer for the account left behind replaces the list of the one on screen.
  it('drops an answer that comes too late, also a failed one', async () => {
    for (const late of [() => Promise.resolve(listed(row('one@y.test'))), () => Promise.reject(new Error('sentinel'))]) {
      open('a');
      let answer!: () => void;
      spammers.list.mockReset().mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve; }).then(late)).mockResolvedValue(listed(row('two@y.test')));
      const view = await show();
      open('b'); await settle();
      answer(); await settle();
      expect(view.container.textContent).toContain('two@y.test');
      expect(view.container.textContent).not.toContain('one@y.test');
      expect(view.find('[role="alert"]')).toBeNull();
      cleanup();
    }
  });
});
