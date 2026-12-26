// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Why a message waits in the Outbox.
 *
 * What breaks if this file fails: an account without sending settings says "not
 * connected to the outgoing mail server, it will be sent once it is" for ever,
 * with no way to add them; or an account that can send loses the real reason.
 */

const state: Record<string, unknown> = {};
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((select: (s: Record<string, unknown>) => unknown) => select(state), { getState: () => state }),
}));

import { OutboxWaitReason } from '../../../../../src/components/settings/OutboxWaitReason';
import { cleanup, fire, render, settle, type Mounted } from '../../../../helpers/render';

const smtpConfig = { host: 'smtp.x.test', port: 465, secure: true, username: 'b@x.test' };
const opened = vi.fn();
const selectAccount = vi.fn(async (id: string) => { state.activeAccountId = id; return true; });
const button = (view: Mounted) => view.all('button').find((item) => item.textContent === 'Set up sending') ?? null;

beforeEach(() => {
  vi.clearAllMocks();
  selectAccount.mockImplementation(async (id) => { state.activeAccountId = id; return true; });
  Object.assign(state, {
    activeAccountId: 'a',
    selectAccount,
    accounts: [
      { id: 'a', email: 'a@x.test', imapConfig: { host: 'imap.x.test', username: 'a@x.test' }, smtpConfig: null, smtpConfigured: false },
      { id: 'b', email: 'b@x.test', imapConfig: { host: 'imap.x.test', username: 'b@x.test' }, smtpConfig, smtpConfigured: true },
      { id: 'c', email: 'c@x.test', imapConfig: { host: 'imap.x.test', username: 'c@x.test' }, smtpConfig: null, smtpConfigured: false },
    ],
  });
  document.addEventListener('sarvinbox:open-smtp-setup', opened);
});
afterEach(() => { document.removeEventListener('sarvinbox:open-smtp-setup', opened); cleanup(); });

describe('OutboxWaitReason', () => {
  // Breaks: the message waits for a connection nobody can make, and says so.
  it('says that sending is not set up, and opens the setup', async () => {
    const view = render(<OutboxWaitReason accountId="a" lastError="Sarv Inbox is not connected to the outgoing mail server." failed={false} />);
    expect(view.container.textContent).toContain('Sending is not set up for this account.');
    expect(view.container.textContent).not.toContain('not connected');
    fire(button(view), 'click'); await settle();
    expect(opened).toHaveBeenCalledOnce();
    expect(selectAccount).not.toHaveBeenCalled();
  });

  // Breaks: the button sets up sending for the account on screen instead of the
  // one whose message waits.
  it('opens the account the message belongs to first', async () => {
    const view = render(<OutboxWaitReason accountId="c" lastError={null} failed={false} />);
    fire(button(view), 'click'); await settle();
    expect(selectAccount).toHaveBeenCalledWith('c');
    expect(selectAccount.mock.invocationCallOrder[0]).toBeLessThan(opened.mock.invocationCallOrder[0]);
  });

  it.each([
    ['refused', async () => false],
    ['failed', async () => { throw new Error('main is busy'); }],
  ])('sets nothing up for another account when that switch was %s', async (_how, answer) => {
    selectAccount.mockImplementationOnce(answer);
    const view = render(<OutboxWaitReason accountId="c" lastError={null} failed={false} />);
    fire(button(view), 'click'); await settle();
    expect(opened).not.toHaveBeenCalled();
    expect(view.find('[role="alert"]')?.textContent).toContain('could not be opened right now');
  });

  // Breaks: the real reason of a message in an account that can send, or of one
  // the server refused before sending was removed, is hidden.
  it('shows what the last try said everywhere else', () => {
    const reason = (props: { accountId: string | null; failed?: boolean }) => {
      const view = render(<OutboxWaitReason lastError="The server did not accept this message (reply code 550)." failed={false} {...props} />);
      const text = view.container.textContent;
      view.unmount();
      return text;
    };
    expect(reason({ accountId: 'b' })).toBe('The server did not accept this message (reply code 550).');
    expect(reason({ accountId: 'a', failed: true })).toBe('The server did not accept this message (reply code 550).');
    expect(reason({ accountId: 'removed' })).toBe('The server did not accept this message (reply code 550).');
    // A row of the start-up database names no account: the open one's.
    expect(reason({ accountId: null })).toContain('Sending is not set up');
  });

  it('shows nothing for a message that was not tried yet', () => {
    expect(render(<OutboxWaitReason accountId="b" lastError={null} failed={false} />).container.textContent).toBe('');
  });
});
