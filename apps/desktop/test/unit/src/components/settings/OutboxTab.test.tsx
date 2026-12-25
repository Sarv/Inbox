// @vitest-environment happy-dom
import { PGP_UNLOCK_THEN_RETRY_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { SEND_MAYBE_SENT_MESSAGE } from '@sarvinbox/core/send-status';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OutboxTab } from '../../../../../src/components/settings/OutboxTab';
import { useEmailStore } from '../../../../../src/store/email-store';
import { showSendNotice, useSendNoticeStore } from '../../../../../src/store/send-notice';
import { formatSendTime } from '../../../../../src/utils/time-presets';
import { fire, render, settle } from '../../../../helpers/render';

// The real frame needs a layout engine; the preview test only needs to know
// what the Outbox hands it.
vi.mock('../../../../../src/components/SandboxedEmailBody', () => ({
  SandboxedEmailBody: (props: { html: string; blockRemoteImages?: boolean }) => (
    <div data-frame data-block={String(props.blockRemoteImages ?? true)}>{props.html}</div>
  ),
}));

// What breaks if this suite goes red: the only way to move a message that is
// already scheduled. The menu is absolutely positioned inside a row of the
// scheduled list, so a clipping ancestor or a missed click hands the reader a
// button that does nothing — and the message goes out at the old time.

const SCHEDULED_AT = 2_000_000_000; // far enough ahead to always classify as scheduled

const api = {
  outbox: {
    list: vi.fn(async () => ({
      success: true,
      data: [
        {
          id: 11,
          // Whose outbox row this is: every action on it names this account.
          accountId: 'acct-1',
          to: 'friend@example.com',
          subject: 'Later',
          status: 'pending',
          attempts: 0,
          createdAt: 1_700_000_000,
          nextRetryAt: SCHEDULED_AT,
          scheduledAt: SCHEDULED_AT,
        },
      ] as Array<Record<string, unknown>>,
    })),
    onChanged: vi.fn(() => () => {}),
    get: vi.fn(),
    retry: vi.fn(),
    retryAll: vi.fn(),
    discardAll: vi.fn(),
    delete: vi.fn(),
  },
  opQueue: {
    failed: vi.fn(async (): Promise<{ success: boolean; data: unknown[] }> => ({ success: true, data: [] })),
    retryOne: vi.fn(),
    delete: vi.fn(),
    retry: vi.fn(),
    discardAll: vi.fn(),
  },
  smtp: {
    rescheduleSend: vi.fn(async (_id: number, _sendAt: number) => ({ success: true, moved: true })),
    cancelSend: vi.fn(),
    commitSend: vi.fn(),
  },
};

/** Mount, let the initial load settle, and open the row's reschedule menu. */
const openReschedule = async () => {
  const view = render(<OutboxTab />);
  await settle();
  fire(view.byLabel('Change delivery time'), 'click');
  return view;
};

beforeEach(() => {
  vi.clearAllMocks();
  api.outbox.onChanged.mockReturnValue(() => {});
  api.smtp.rescheduleSend.mockResolvedValue({ success: true, moved: true });
  vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: api }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('OutboxTab scheduled rows', () => {
  // Breaks: the user schedules a message, shuts the computer, and learns only
  // from the recipient that it did not leave at the time they chose.
  it('says what a scheduled message needs to leave on time', async () => {
    const view = render(<OutboxTab />);
    await settle();
    expect(view.container.textContent).toContain('Sarv Inbox must be running and the computer awake at this time. Otherwise it is sent when you next open the app.');
    view.unmount();
  });

  // Breaks (LT-120): the Outbox writes a time as "2033-05-18T…, 09:03:20", to the
  // second, where every other place says "Wed 18 May, 9:03".
  it('writes the time as the composer does', async () => {
    const view = render(<OutboxTab />);
    await settle();
    expect(view.container.textContent).toContain(formatSendTime(SCHEDULED_AT));
    expect(view.container.textContent).not.toContain(new Date(SCHEDULED_AT * 1000).toLocaleString());
    view.unmount();
  });

  // THE reported bug. `overflow-hidden` on the list clipped the absolutely
  // positioned menu, so the clock button opened a menu nobody could see. happy-dom
  // does no layout, so the clipping itself is unobservable — the class is the
  // only thing a test can hold onto.
  it('does not clip the row that holds the reschedule menu', async () => {
    const view = render(<OutboxTab />);
    await settle();

    const list = view.byLabel('Change delivery time')?.closest('.divide-y');
    expect(list).not.toBeNull();
    expect(list?.className).not.toContain('overflow-hidden');
    view.unmount();
  });

  it('opens the delivery-time menu from the clock button', async () => {
    const view = await openReschedule();

    expect(view.all('button').some((button) => button.textContent?.includes('Tomorrow morning'))).toBe(true);
    expect(view.byLabel('Change delivery time')?.getAttribute('aria-expanded')).toBe('true');
    view.unmount();
  });

  // Regression: picking a preset has to reach main with the row's id and the
  // chosen epoch. A menu that renders but never calls through is the same
  // broken button from the reader's side.
  it('reschedules the row to the time the reader picked', async () => {
    const view = await openReschedule();

    const preset = view.all('button').find((button) => button.textContent?.includes('Tomorrow morning'));
    fire(preset ?? null, 'click');
    await settle();

    expect(api.smtp.rescheduleSend).toHaveBeenCalledTimes(1);
    const [id, sendAt, accountId] = api.smtp.rescheduleSend.mock.calls[0] as unknown as [number, number, string];
    expect(id).toBe(11);
    expect(accountId).toBe('acct-1');
    expect(sendAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    // The list is re-read, or the row keeps showing the old time.
    expect(api.outbox.list).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  // The drain got there first: the reader is told, rather than shown a new time
  // for a message that is already gone.
  it('says so when the message was already on its way', async () => {
    api.smtp.rescheduleSend.mockResolvedValue({ success: true, moved: false });
    const view = await openReschedule();

    fire(view.all('button').find((button) => button.textContent?.includes('Tomorrow morning')) ?? null, 'click');
    await settle();

    expect(view.container.textContent).toContain('already on its way');
    view.unmount();
  });

  // A failing bridge must not leave the tab stuck on a spinner with no reason.
  // Changed on purpose: a fixed sentence, not the bridge's own words.
  it('surfaces a rejected reschedule instead of throwing', async () => {
    api.smtp.rescheduleSend.mockRejectedValue(new Error('SendQueue not initialized'));
    const view = await openReschedule();

    fire(view.all('button').find((button) => button.textContent?.includes('Tomorrow morning')) ?? null, 'click');
    await settle();

    expect(view.container.textContent).toContain('That did not work. Please try again.');
    expect(view.container.textContent).not.toContain('SendQueue');
    view.unmount();
  });

  // "Send now" says what main reports for THAT message. It used to say
  // "Message sent." for any answer that was not `deferred`: for a send refused
  // for good, one no longer in the Outbox, or one whose account is not open.
  describe('Send now', () => {
    const sendNow = async (answer: Record<string, unknown>) => {
      api.smtp.commitSend.mockResolvedValue(answer as never);
      const view = render(<OutboxTab />);
      await settle();
      fire(view.byLabel('Send now'), 'click');
      await settle();
      expect(api.smtp.commitSend).toHaveBeenCalledWith(11, 'acct-1');
      return view;
    };

    // Breaks: a delivered message is not called sent.
    it('says sent when main reports it sent', async () => {
      const view = await sendNow({ success: true, outcome: 'sent' });
      expect(view.container.textContent).toContain('Message sent.');
      view.unmount();
    });

    // Transient: offline or retrying — on its way, not sent yet.
    it.each([
      [{ success: true, outcome: 'queued' }],
      [{ success: true, outcome: 'deferred', deferred: true }],
    ])('says it is on its way for %j', async (answer) => {
      const view = await sendNow(answer);
      expect(view.container.textContent).toContain('it will go out as soon as the server answers');
      expect(view.container.textContent).not.toContain('Message sent.');
      view.unmount();
    });

    // Breaks: THE regression — a refusal was shown as "Message sent.".
    it.each([
      [{ success: false, notFound: true, error: 'This message is no longer in the Outbox.' }, 'no longer in the Outbox'],
      [{ success: false, unavailable: true, error: 'The account this message is sent from is not available right now.' }, 'not available right now'],
      [{ success: false, outcome: 'failed', failed: 1, error: '550 mailbox unavailable' }, '550 mailbox unavailable'],
      [{ success: false }, 'could not be sent'],
    ])('shows the refusal for %j, never "Message sent."', async (answer, shown) => {
      const view = await sendNow(answer);
      expect(view.container.textContent).toContain(shown);
      expect(view.container.textContent).not.toContain('Message sent.');
      view.unmount();
    });
  });

  // Click-away: the menu must close on a press elsewhere, or it sits over the
  // rows below and eats the next click.
  it('closes the menu on a press outside it', async () => {
    const view = await openReschedule();
    expect(view.all('button').some((button) => button.textContent?.includes('Tomorrow morning'))).toBe(true);

    fire(document.body, 'mousedown');
    await settle();

    expect(view.all('button').some((button) => button.textContent?.includes('Tomorrow morning'))).toBe(false);
    expect(api.smtp.rescheduleSend).not.toHaveBeenCalled();
    view.unmount();
  });
});

// What breaks if this block goes red: the Outbox telling the reader a message
// is still queued when it is already in the recipient's inbox — the row SMTP
// accepted but whose Sent-folder copy hasn't been filed yet. Beside it sat a
// Discard bin, offering to throw away mail that had already gone.
describe('OutboxTab delivered rows', () => {
  const row = (over: Record<string, unknown>) => ({
    id: 21,
    accountId: 'acct-1',
    to: 'friend@example.com',
    subject: 'hi',
    status: 'pending',
    retryCount: 0,
    lastError: null,
    nextRetryAt: null,
    scheduledAt: null,
    smtpAccepted: false,
    sentAppendPending: false,
    createdAt: 1_700_000_000,
    ...over,
  });

  /** Mount with exactly these outbox rows. */
  const show = async (rows: Array<Record<string, unknown>>) => {
    api.outbox.list.mockResolvedValue({ success: true, data: rows });
    const view = render(<OutboxTab />);
    await settle();
    return view;
  };

  it('keeps a message SMTP has accepted out of the queued list', async () => {
    const view = await show([row({ status: 'append_pending', smtpAccepted: true, sentAppendPending: true })]);

    expect(view.container.textContent).toContain('Messages (0)');
    expect(view.container.textContent).toContain('Outbox is empty');
    // Nothing that implies the mail can still be stopped.
    expect(view.byLabel('Discard send')).toBeNull();
    view.unmount();
  });

  it('says the message was sent and where it is, rather than saying nothing', async () => {
    const view = await show([row({ status: 'append_pending', smtpAccepted: true, sentAppendPending: true })]);

    expect(view.container.textContent).toContain('1 message has been sent');
    expect(view.container.textContent).toContain('Sent folder');
    view.unmount();
  });

  it('counts several delivered messages in the plural', async () => {
    const view = await show([
      row({ id: 21, status: 'append_pending', smtpAccepted: true }),
      row({ id: 22, status: 'pending', smtpAccepted: true }),
    ]);

    expect(view.container.textContent).toContain('2 messages have been sent');
    view.unmount();
  });

  it('leaves a genuinely queued message in the list, unchanged', async () => {
    const view = await show([row({})]);

    expect(view.container.textContent).toContain('Messages (1)');
    expect(view.container.textContent).toContain('Queued');
    expect(view.container.textContent).not.toContain('has been sent');
    view.unmount();
  });

  // The badge reads from the shared classifier now; these are the readings it
  // has to keep giving for every row that IS still in the list.
  // Breaks (W20): a bin beside a message that can no longer be held back; it is
  // "discarded" and delivered.
  it('badges a send mid-transmission as sending, not queued, with no bin', async () => {
    const view = await show([row({ status: 'executing' })]);
    expect(view.container.textContent).toContain('Sending');
    expect(view.byLabel('Discard send')).toBeNull();
    expect(view.byLabel('Retry send')).toBeNull();
    view.unmount();
  });

  it('badges a backing-off send with its attempt count', async () => {
    const view = await show([row({ retryCount: 2, lastError: 'connection reset' })]);
    expect(view.container.textContent).toContain('Retrying (2)');
    view.unmount();
  });

  // Breaks: a message no server could be reached for reads "Queued", as if new.
  it('badges a send that has been tried, with nothing to count, as waiting', async () => {
    const view = await show([row({ retryCount: 0, lastError: 'could not be reached' })]);
    expect(view.container.textContent).toContain('Waiting to try again');
    expect(view.container.textContent).not.toContain('Queued');
    view.unmount();
  });

  // Breaks: a message waits for ever behind "it will be sent once it is
  // connected", for an account that has nothing to connect with.
  it('offers to set up sending for an account that has no settings for it', async () => {
    useEmailStore.setState({ accounts: [{ id: 'acct-1', email: 'me@example.com', imapConfig: { host: 'imap.example.com', port: 993, username: 'me@example.com', secure: true } }] as never });
    const view = await show([row({ retryCount: 1, lastError: 'This account is not connected to its outgoing mail server.', nextRetryAt: Math.floor(Date.now() / 1000) + 60 })]);
    expect(view.container.textContent).toContain('Sending is not set up for this account.');
    // Nor a time it would be sent at: no try can succeed.
    expect(view.container.textContent).not.toContain('Trying again at');
    expect(view.all('button').some((item) => item.textContent === 'Set up sending')).toBe(true);
    view.unmount();
    useEmailStore.setState({ accounts: [] });
  });

  // Breaks (W21): the message waits for minutes after the connection is back,
  // with no word of when it goes and no way to send it now.
  it('says when a waiting message goes, and sends it now on request', async () => {
    const soon = new Date();
    soon.setHours(23, 59, 0, 0);
    const later = Math.floor(soon.getTime() / 1000) + 2 * 86_400;
    const view = await show([
      row({ retryCount: 1, lastError: 'The server took too long to answer.', nextRetryAt: Math.floor(soon.getTime() / 1000) }),
      row({ id: 22, lastError: 'could not be reached', nextRetryAt: later }),
      row({ id: 23 }),
    ]);
    const time = { hour: 'numeric', minute: '2-digit' } as const;
    expect(view.container.textContent).toContain(`Trying again at ${soon.toLocaleTimeString(undefined, time)}.`);
    expect(view.container.textContent).toContain(`Trying again at ${new Date(later * 1000).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...time })}.`);
    // A new message that waits for its first try has neither.
    const retry = view.all('button[aria-label="Retry send"]');
    expect(retry).toHaveLength(2);
    api.outbox.retry.mockResolvedValueOnce({ success: true, data: { outcome: 'queued', connected: false, lastError: null } });
    fire(retry[1]!, 'click');
    await settle();
    expect(api.outbox.retry).toHaveBeenCalledWith(22, 'acct-1');
    expect(view.container.textContent).toContain('re-queued');
    // And the page no longer says that a failed message goes out by itself.
    expect(view.container.textContent).toContain('a failed one goes out only when you press Retry');
    view.unmount();
  });

  // Breaks (W29): people in Cc and Bcc are nowhere on the page.
  it('lists everybody on a message', async () => {
    const view = await show([row({ cc: 'c@x.example', bcc: 'b@x.example' }), row({ id: 22, to: '', cc: '', bcc: 'only@x.example' }), row({ id: 23, to: '' })]);
    expect(view.container.textContent).toContain('To: friend@example.com · Cc: c@x.example · Bcc: b@x.example');
    expect(view.container.textContent).toContain('Bcc: only@x.example');
    expect(view.container.textContent).toContain('To: (unknown)');
    view.unmount();
  });

  // Breaks (W29): "Still failing: …" stays above the list and reads as said of
  // another message, which came after it.
  it('takes a notice away once the list is another one, and not before', async () => {
    let changed: () => void = () => {};
    api.outbox.onChanged.mockImplementation(((listener: () => void) => { changed = listener; return () => {}; }) as never);
    const failed = row({ status: 'failed', lastError: 'boom' });
    const view = await show([failed]);
    api.outbox.retry.mockResolvedValueOnce({ success: true, data: { outcome: 'failed', connected: true, lastError: 'boom' } });
    fire(view.byLabel('Retry send'), 'click');
    await settle();
    expect(view.container.textContent).toContain('Still failing: boom');
    changed();
    await settle();
    expect(view.container.textContent).toContain('Still failing: boom');
    api.outbox.list.mockResolvedValue({ success: true, data: [failed, row({ id: 40 })] });
    changed();
    await settle();
    expect(view.container.textContent).not.toContain('Still failing');
    view.unmount();
  });

  // Breaks: an Outbox that cannot be read says "Outbox is empty", with mail in it.
  it('does not call an Outbox it could not read empty', async () => {
    api.outbox.list.mockRejectedValue(new Error('SENTINEL'));
    const view = render(<OutboxTab />);
    await settle();
    expect(view.container.textContent).toContain('The Outbox could not be read');
    expect(view.container.textContent).not.toContain('Outbox is empty');
    expect(view.container.textContent).not.toContain('Messages (0)');
    api.outbox.list.mockResolvedValue({ success: false, data: [] } as never);
    fire(view.byLabel('Refresh outbox'), 'click');
    await settle();
    expect(view.container.textContent).toContain('The Outbox could not be read');
    api.outbox.list.mockResolvedValue({ success: true, data: [] });
    fire(view.byLabel('Refresh outbox'), 'click');
    await settle();
    expect(view.container.textContent).toContain('Outbox is empty');
    view.unmount();
  });

  // Breaks (W29): a delete that never reached the server stands in a list that
  // could not be read, and the page says "Failed actions (0), No failed actions".
  it('does not say that no action failed when it could not read them, and still shows the messages', async () => {
    const text = (view: ReturnType<typeof render>) => view.container.textContent ?? '';
    api.opQueue.failed.mockRejectedValueOnce(new Error('SENTINEL'));
    const view = await show([row({ subject: 'Still here' })]);
    for (const unreadable of [true, true, false]) {
      expect(text(view).includes('Failed actions could not be read')).toBe(unreadable);
      expect(text(view).includes('Failed actions (0)')).toBe(!unreadable);
      expect(text(view).includes('No failed actions')).toBe(!unreadable);
      expect(text(view)).toContain('Still here');
      if (api.opQueue.failed.mock.calls.length === 1) api.opQueue.failed.mockResolvedValueOnce({ success: false, data: [] });
      fire(view.byLabel('Refresh outbox'), 'click');
      await settle();
    }
    view.unmount();
  });

  const escape = () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); };

  // Breaks (EXT-P10, W29): Escape does nothing in the preview, and with the time
  // menu open it leaves the Outbox for the Inbox.
  it('closes the preview, and the time menu, with Escape and nothing else', async () => {
    const outside = vi.fn();
    document.addEventListener('keydown', outside);
    const view = await show([row({ nextRetryAt: SCHEDULED_AT, scheduledAt: SCHEDULED_AT })]);
    api.outbox.get.mockResolvedValue({ success: true, data: { to: [], cc: [], bcc: [], subject: 'hi', body: 'text', htmlBody: '', status: 'pending', lastError: null, createdAt: 1, attachments: [] } });
    fire(view.byLabel('Preview message'), 'click');
    await settle();
    expect(document.querySelector('[role="dialog"][aria-label="Message preview"]')).not.toBeNull();
    escape();
    await settle();
    expect(document.querySelector('[role="dialog"][aria-label="Message preview"]')).toBeNull();
    fire(view.byLabel('Change delivery time'), 'click');
    expect(view.byLabel('Change delivery time')?.getAttribute('aria-expanded')).toBe('true');
    escape();
    await settle();
    expect(view.byLabel('Change delivery time')?.getAttribute('aria-expanded')).toBe('false');
    expect(outside).not.toHaveBeenCalled();
    document.removeEventListener('keydown', outside);
    view.unmount();
  });

  // Breaks (W29, x-writing-5): "Cancel" and "Cancel message" side by side say
  // the same; and the page jumps down as the question opens.
  it('asks before a scheduled message is dropped, in words that differ, without moving the page', async () => {
    const view = await show([row({ nextRetryAt: SCHEDULED_AT, scheduledAt: SCHEDULED_AT })]);
    fire(view.byLabel('Cancel scheduled message'), 'click');
    await settle();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect([...dialog.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Keep it', 'Do not send']);
    expect(dialog.closest('.space-y-6')).toBeNull();
    fire(dialog.querySelectorAll('button')[0]!, 'click');
    await settle();
    expect(api.smtp.cancelSend).not.toHaveBeenCalled();
    view.unmount();
  });

  it('badges a dead-lettered send as failed', async () => {
    const view = await show([row({ status: 'failed', retryCount: 5, lastError: 'mailbox unavailable' })]);
    expect(view.container.textContent).toContain('Failed');
    view.unmount();
  });

  // Breaks: a message that may have reached people is shown as "failed": the user sends it
  // again without knowing that they may have it.
  it('says of a message the server never confirmed that it may have been sent', async () => {
    api.outbox.retry.mockResolvedValueOnce({ success: true, data: { outcome: 'failed', connected: true, lastError: SEND_MAYBE_SENT_MESSAGE } } as never);
    const view = await show([row({ status: 'failed', lastError: SEND_MAYBE_SENT_MESSAGE })]);
    expect(view.container.textContent).toContain('May have been sent');
    expect(view.container.textContent).toContain(SEND_MAYBE_SENT_MESSAGE);
    expect(view.all('span').map((badge) => badge.textContent)).not.toContain('Failed');
    // Nothing here for "Retry all": pressed for mail that did not leave.
    expect(view.all('button').some((button) => button.textContent?.trim() === 'Retry all')).toBe(false);

    fire(view.byLabel('Retry send'), 'click');
    await settle();
    expect(view.container.textContent).not.toContain('Still failing');

    fire(view.byLabel('Discard send'), 'click');
    await settle();
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('If it has already been sent, that is not undone.');
    fire(document.querySelectorAll('[role="dialog"] button')[0]!, 'click');
    await settle();
    fire([...view.all('button')].find((button) => button.textContent?.trim() === 'Discard all')!, 'click');
    await settle();
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Those that may already have been sent are not called back.');
    view.unmount();
  });

  // Breaks: one being confirmed right now offers Retry or a bin, and goes out twice.
  it('badges one the server has and has not confirmed yet as sending', async () => {
    const view = await show([row({ status: 'handed_over' })]);
    expect(view.container.textContent).toContain('Sending');
    expect(view.byLabel('Discard send')).toBeNull();
    view.unmount();
  });

  // Breaks: a queued send that met an OpenPGP key locked this session (a
  // scheduled send after a restart) dead-ends with nothing saying the fix —
  // main stores the fixed "unlock, then retry" text as the row's error, and
  // Retry must send it once the key is unlocked.
  it('shows a send refused for a locked key with what to do, and retries it', async () => {
    api.outbox.retry.mockResolvedValueOnce({ success: true, data: { outcome: 'sent', connected: true, lastError: null } } as never);
    const view = await show([row({ status: 'failed', lastError: PGP_UNLOCK_THEN_RETRY_MESSAGE })]);
    expect(view.container.textContent).toContain('Unlock your key in Settings → Encryption, then retry.');
    fire(view.byLabel('Retry send'), 'click');
    await settle();
    expect(api.outbox.retry).toHaveBeenCalledWith(21, 'acct-1');
    expect(view.container.textContent).toContain('Message sent.');
    view.unmount();
  });
});

// Breaks: an Outbox action reaches another account's row. Row ids are numbers
// in ONE account's outbox (send 21 exists in every account that has sent 21
// mails), so the tab names, on every action, the account main listed the row
// for — not the account that is active when the button is pressed.
describe('OutboxTab names the account of the row it acts on', () => {
  const failedSend = { id: 21, accountId: 'acct-2', to: 'a@example.com', subject: 'x', status: 'failed', retryCount: 5, lastError: 'boom', nextRetryAt: null, scheduledAt: null, createdAt: 1_700_000_000 };
  const scheduled = { id: 11, accountId: 'acct-2', to: 'b@example.com', subject: 'Later', status: 'pending', retryCount: 0, lastError: null, nextRetryAt: SCHEDULED_AT, scheduledAt: SCHEDULED_AT, createdAt: 1_700_000_000 };
  const failedOp = { id: 9, accountId: 'acct-2', type: 'move', folderPath: 'INBOX', folderName: 'Inbox', destinationName: 'Archive', subject: 'Fair 3', sender: 'Mia', uid: 3, status: 'failed', retryCount: 5, lastError: 'NO', createdAt: 1_700_000_000, data: { destPath: 'Archive' } };

  const show = async () => {
    api.outbox.list.mockResolvedValue({ success: true, data: [failedSend, scheduled] });
    api.opQueue.failed.mockResolvedValue({ success: true, data: [failedOp] });
    const view = render(<OutboxTab />);
    await settle();
    return view;
  };
  const accept = () => {
    const confirmButton = [...document.querySelectorAll('button')].find((b) => /^(Discard|Do not send)$/.test(b.textContent ?? ''));
    fire(confirmButton ?? null, 'click');
  };

  it('passes the row\'s account to every action on a send or a failed action', async () => {
    api.outbox.retry.mockResolvedValue({ success: true, data: { outcome: 'queued', connected: true, lastError: null } } as never);
    api.opQueue.retryOne.mockResolvedValue({ success: true } as never);
    api.opQueue.delete.mockResolvedValue({ success: true } as never);
    api.outbox.get.mockResolvedValue({ success: false, error: 'x' });
    api.outbox.delete.mockResolvedValue({ success: true } as never);
    api.smtp.commitSend.mockResolvedValue({ success: true, outcome: 'sent' } as never);
    api.smtp.cancelSend.mockResolvedValue({ success: true, cancelled: true } as never);
    const view = await show();

    fire(view.byLabel('Retry send'), 'click'); await settle();
    // The queued list's preview (the scheduled list's is first on the page).
    fire(view.all('[aria-label="Preview message"]')[1], 'click'); await settle();
    fire(view.byLabel('Send now'), 'click'); await settle();
    fire(view.byLabel('Retry failed action'), 'click'); await settle();
    fire(view.byLabel('Discard send'), 'click'); await settle(); accept(); await settle();
    fire(view.byLabel('Cancel scheduled message'), 'click'); await settle(); accept(); await settle();
    fire(view.byLabel('Discard failed action'), 'click'); await settle(); accept(); await settle();

    expect(api.outbox.retry).toHaveBeenCalledWith(21, 'acct-2');
    expect(api.outbox.get).toHaveBeenCalledWith(21, 'acct-2');
    expect(api.smtp.commitSend).toHaveBeenCalledWith(11, 'acct-2');
    expect(api.opQueue.retryOne).toHaveBeenCalledWith(9, 'acct-2');
    expect(api.outbox.delete).toHaveBeenCalledWith(21, 'acct-2');
    expect(api.smtp.cancelSend).toHaveBeenCalledWith(11, 'acct-2');
    expect(api.opQueue.delete).toHaveBeenCalledWith(9, 'acct-2');
    view.unmount();
  });

  // Breaks: a refused discard (its account is not available) still drops the
  // row from the list, as if the message had been thrown away.
  // CASA 6.2.1. Breaks: the failed action shows anything but main's fixed
  // words (it used to print the command sent and the server's reply, which
  // main no longer sends).
  it('shows what failed in main\'s words, and no command or server line', async () => {
    api.outbox.list.mockResolvedValue({ success: true, data: [] });
    api.opQueue.failed.mockResolvedValue({ success: true, data: [{ ...failedOp, lastError: 'The server did not accept this change (TRYCREATE).' }] });
    const view = render(<OutboxTab />);
    await settle();

    expect(document.body.textContent).toContain('The server did not accept this change (TRYCREATE).');
    expect(document.body.textContent).not.toContain('Server: ');
    expect(document.body.textContent).not.toContain('Sent: ');
    view.unmount();
  });

  it('keeps a row main refused to discard, and says why', async () => {
    api.outbox.delete.mockResolvedValue({ success: false, error: 'The account this message is sent from is not available right now.' } as never);
    const view = await show();

    fire(view.byLabel('Discard send'), 'click'); await settle(); accept(); await settle();

    expect(view.container.textContent).toContain('The account this message is sent from is not available right now.');
    expect(view.container.textContent).toContain('boom');
    view.unmount();
  });

  // Breaks: a refused cancel or move (its account is not available) reads as
  // "Too late — it is already on its way" for a message that was not touched.
  it('says why a cancel was refused, not that it was too late', async () => {
    api.smtp.cancelSend.mockResolvedValue({ success: false, cancelled: false, error: 'The account this message is sent from is not available right now.' } as never);
    const view = await show();

    fire(view.byLabel('Cancel scheduled message'), 'click'); await settle(); accept(); await settle();

    expect(view.container.textContent).toContain('The account this message is sent from is not available right now.');
    expect(view.container.textContent).not.toContain('Too late');
    view.unmount();
  });

  // A refusal with no reason still says something; a cancel main could not
  // make in time still says it was too late.
  it('words a refused cancel without a reason, and a late one as too late', async () => {
    api.smtp.cancelSend.mockResolvedValueOnce({ success: false, cancelled: false } as never);
    const view = await show();
    fire(view.byLabel('Cancel scheduled message'), 'click'); await settle(); accept(); await settle();
    expect(view.container.textContent).toContain('The message could not be cancelled.');

    api.smtp.cancelSend.mockResolvedValueOnce({ success: true, cancelled: false } as never);
    fire(view.byLabel('Cancel scheduled message'), 'click'); await settle(); accept(); await settle();
    expect(view.container.textContent).toContain('Too late to cancel');
    view.unmount();
  });

  // Breaks: a failed action main refused to discard leaves the list as if it had.
  it('keeps a failed action main refused to discard', async () => {
    api.opQueue.delete.mockResolvedValueOnce({ success: false, error: 'The account this message is sent from is not available right now.' } as never);
    const view = await show();
    fire(view.byLabel('Discard failed action'), 'click'); await settle(); accept(); await settle();
    expect(view.container.textContent).toContain('The account this message is sent from is not available right now.');
    expect(view.byLabel('Discard failed action')).not.toBeNull();
    view.unmount();
  });

  /** The text of the page with these failed actions on it. */
  const shownOps = async (rows: Array<Record<string, unknown>>): Promise<string> => {
    api.outbox.list.mockResolvedValue({ success: true, data: [] });
    api.opQueue.failed.mockResolvedValue({ success: true, data: rows.map((row, id) => ({ ...failedOp, id, ...row })) });
    const view = render(<OutboxTab />);
    await settle();
    const text = view.container.textContent!;
    view.unmount();
    return text;
  };

  // Changed on purpose (LT-060): the list named the kind and the number of an
  // action ("delete · by Message-ID", "move · UID 3 · 5 retries"). Breaks:
  // THE regression, nobody can tell from the list which email it is about.
  it('names the email a failed action is about, not its number', async () => {
    const text = await shownOps([{}, { type: 'delete', folderName: 'Drafts', uid: -281474976710655, subject: '', sender: '' }, { subject: undefined, sender: undefined }]);
    expect(text).toContain('Changes the mail server did not accept, or that could not reach it.');
    expect(text).toContain('Move to Archive in Inbox');
    expect(text).toContain('Fair 3 · Mia · ');
    expect(text).toContain('Delete forever in Drafts(no subject) · ');
    expect(text).toContain('An email that is no longer on this computer · ');
    expect(text).not.toMatch(/UID|retries|2814/);
  });

  // Breaks (LT-060): "moveToTrash in INBOX", "markStarred": the queue's own
  // names. Every kind the queue has must read as the app's own words.
  it.each([
    ['markRead', 'Mark as read'], ['markUnread', 'Mark as unread'], ['markStarred', 'Add the star'], ['markUnstarred', 'Remove the star'],
    ['markAnswered', 'Mark as replied to'], ['markForwarded', 'Mark as forwarded'], ['setImportance', 'Change the importance'],
    ['copy', 'Copy to Archive'], ['moveToTrash', 'Move to Trash'], ['moveToSpam', 'Move to Spam'], ['archive', 'Archive'], ['delete', 'Delete forever'],
    ['setLabel', 'Add the label “Archive”'], ['removeLabel', 'Remove the label “Archive”'],
    ['applyCategoryLabel', 'Add the category “Archive”'], ['removeCategoryLabel', 'Remove the category “Archive”'],
    ['setCategorySelection', 'Change the categories'], ['removeGmailLabels', 'Remove old labels'], ['readBack', 'Read this email again'],
    ['somethingNew', 'Change an email'],
  ])('says what %s was to do', async (type, words) => {
    expect(await shownOps([{ type }])).toContain(`${words} in Inbox`);
  });

  // Breaks: a category or a target that is not known reads "“undefined”".
  it('names the categories of a failed action, and nothing it does not know', async () => {
    const text = await shownOps([
      { type: 'applyCategoryLabel', destinationName: undefined, data: { categories: [{ slug: 'finance', name: 'Finance' }, { slug: 'travel' }] } },
      { type: 'removeCategoryLabel', destinationName: undefined, data: null },
      { type: 'move', destinationName: undefined },
    ]);
    expect(text).toContain('Add the category “Finance, travel” in');
    expect(text).toContain('Remove the category in');
    expect(text).toContain('Move to another folder in');
  });

  // Breaks (LT-026): the question says only that the change "can't be
  // recovered", and the user finds the email somewhere else afterwards.
  it('says before a discard that the emails go back to how the server has them', async () => {
    const view = await show();
    fire(view.byLabel('Discard failed action'), 'click'); await settle();
    expect(document.body.textContent).toContain('The email goes back to how it is on the mail server.');
    accept(); await settle();
    expect(api.opQueue.delete).toHaveBeenCalledWith(9, 'acct-2');
    fire(view.all('button').filter((button) => button.textContent?.includes('Discard all')).at(-1)!, 'click'); await settle();
    expect(document.body.textContent).toContain('The emails go back to how they are on the mail server.');
    view.unmount();
  });

  // Breaks (LT-062): the notice "It is in the Outbox" stays over the open Outbox,
  // also after its message was discarded; or it goes though the list could not be read.
  it('closes the notices that point here, when it opens and at every read of the list', async () => {
    const problem = () => showSendNotice('Not sent.', { problem: true, outbox: true });
    problem();
    api.outbox.list.mockResolvedValueOnce({ success: false, data: [] });
    api.opQueue.failed.mockResolvedValue({ success: true, data: [] });
    const changed: Array<() => Promise<unknown>> = [];
    api.outbox.onChanged.mockImplementation(((read: () => Promise<unknown>) => { changed.push(read); return () => {}; }) as never);
    const view = render(<OutboxTab />);
    await settle();
    expect(useSendNoticeStore.getState().notices).toHaveLength(1);
    api.outbox.list.mockResolvedValue({ success: true, data: [] });
    await changed[0]!(); await settle();
    expect(useSendNoticeStore.getState().notices).toEqual([]);
    problem();
    await changed[0]!(); await settle();
    expect(useSendNoticeStore.getState().notices).toEqual([]);
    view.unmount();
  });

  // Breaks: a failed action of another account stands there as the active one's, or the
  // list says "200+" for two accounts whose lists are whole.
  it('names the account of a failed action that is another account\'s', async () => {
    api.outbox.list.mockResolvedValue({ success: true, data: [] });
    const many = (accountId: string, count: number, more = {}) => Array.from({ length: count }, (_, n) => ({ ...failedOp, id: n + 1, accountId, folderPath: 'Clients', folderName: 'Clients', ...more }));
    const other = { otherAccount: true, accountEmail: 'two@example.test' };
    const shown = async (rows: unknown[]) => {
      api.opQueue.failed.mockResolvedValue({ success: true, data: rows as never });
      const view = render(<OutboxTab />);
      await settle();
      const text = view.container.textContent!;
      view.unmount();
      return text;
    };
    expect(await shown(many('acct-2', 1, other))).toContain('in Clients · two@example.test');
    expect(await shown(many('acct-2', 1, { otherAccount: true, accountEmail: '' }))).toContain('in Clients · another account');
    expect(await shown(many('acct-1', 1))).not.toContain('in Clients ·');
    expect(await shown([...many('acct-1', 150), ...many('acct-2', 150, other)])).toContain('Failed actions (300)');
    expect(await shown(many('acct-1', 200))).toContain('Failed actions (200+)');
  });

  it('words a refused move without a reason', async () => {
    api.smtp.rescheduleSend.mockResolvedValueOnce({ success: false, moved: false } as never);
    const view = await show();
    fire(view.byLabel('Change delivery time'), 'click');
    fire(view.all('button').find((button) => button.textContent?.includes('Tomorrow morning')) ?? null, 'click');
    await settle();
    expect(view.container.textContent).toContain('The message could not be moved.');
    view.unmount();
  });

  it('says why a move was refused, not that it was too late', async () => {
    api.smtp.rescheduleSend.mockResolvedValue({ success: false, moved: false, error: 'The account this message is sent from is not available right now.' } as never);
    const view = await show();

    fire(view.byLabel('Change delivery time'), 'click');
    fire(view.all('button').find((button) => button.textContent?.includes('Tomorrow morning')) ?? null, 'click');
    await settle();

    expect(api.smtp.rescheduleSend.mock.calls[0][2 as never]).toBe('acct-2');
    expect(view.container.textContent).toContain('The account this message is sent from is not available right now.');
    expect(view.container.textContent).not.toContain('Too late');
    view.unmount();
  });
});

describe('OutboxTab preview', () => {
  // A reply or forward carries the original sender's HTML, tracking pixel and
  // all. Breaks: previewing it in the Outbox loads that pixel from the user's
  // IP although they never chose "Load images" for the message (CASA M-4).
  it('keeps remote images blocked in the composed preview', async () => {
    api.outbox.get.mockResolvedValue({
      success: true,
      data: {
        to: ['friend@example.com'], cc: [], bcc: [], subject: 'Re: hi', body: 'Sure',
        htmlBody: '<p>Sure</p><div><img src="https://tracker.example/p.gif"></div>',
        status: 'pending', lastError: null, createdAt: 1_700_000_000, attachments: [],
      },
    });
    const view = render(<OutboxTab />);
    await settle();
    fire(view.all('[aria-label="Preview message"]')[0], 'click');
    await settle();
    const frame = view.find('[data-frame]');
    expect(frame?.textContent).toContain('tracker.example');
    expect(frame?.getAttribute('data-block')).toBe('true');
  });
});

// Breaks: THE regression (1.5.3 review). The Outbox lists every open account's
// sends now — a reply sent as another account and scheduled or failing is in
// THAT account's outbox — so two rows can share an id (send 1 exists in every
// account). Keyed by id alone, React merged them, and a busy or open row
// disabled or opened the other account's row with the same id. And a send of
// an account other than the active one said nothing about whose it is.
describe('OutboxTab with two accounts\' sends', () => {
  const failed = (accountId: string, extra: Record<string, unknown> = {}) => ({
    id: 1, accountId, to: 'friend@example.com', subject: `From ${accountId}`, status: 'failed', retryCount: 5,
    lastError: '550 no such user', nextRetryAt: null, scheduledAt: null, createdAt: 1_700_000_000, ...extra,
  });

  const show = async () => {
    api.outbox.list.mockResolvedValue({
      success: true,
      data: [failed('acct-1'), failed('acct-2', { otherAccount: true, accountEmail: 'two@example.test' })],
    });
    api.opQueue.failed.mockResolvedValue({ success: true, data: [] });
    const view = render(<OutboxTab />);
    await settle();
    return view;
  };

  it('lists both rows with the same id, and says whose the other account\'s is', async () => {
    const view = await show();
    expect(view.container.textContent).toContain('Messages (2)');
    expect(view.container.textContent).toContain('From acct-1');
    expect(view.container.textContent).toContain('From acct-2');
    expect(view.container.textContent).toContain('From two@example.test');
    // The active account's row looks as it always did.
    expect(view.container.textContent?.match(/· From /g)).toHaveLength(1);
    view.unmount();
  });

  it('marks only the row being retried as busy, and retries it in its own account', async () => {
    let finish: (value: unknown) => void = () => {};
    api.outbox.retry.mockImplementationOnce((() => new Promise((resolve) => { finish = resolve; })) as never);
    const view = await show();
    const [first, second] = view.all('[aria-label="Retry send"]') as HTMLButtonElement[];

    fire(second, 'click');
    await settle();
    expect(api.outbox.retry).toHaveBeenCalledWith(1, 'acct-2');
    expect(second.disabled).toBe(true);
    expect(first.disabled).toBe(false);

    finish({ success: true, data: { outcome: 'sent', connected: true, lastError: null } });
    await settle();
    view.unmount();
  });
});

describe('OutboxTab buttons for a whole list', () => {
  const send = (id: number, status: string) => ({ id, accountId: 'acct-1', to: 'a@example.com', subject: `Mail ${id}`, status, retryCount: 5, lastError: null, nextRetryAt: null, scheduledAt: null, createdAt: 1_700_000_000 });
  const op = { id: 9, accountId: 'acct-1', type: 'move', folderPath: 'INBOX', uid: 3, status: 'failed', retryCount: 5, lastError: 'NO', createdAt: 1_700_000_000, data: { targetFolder: 'Archive' } };
  const show = async (what: 'sends' | 'actions') => {
    api.outbox.list.mockResolvedValue({ success: true, data: what === 'sends' ? [send(1, 'failed'), send(2, 'failed'), send(3, 'pending')] : [] });
    api.opQueue.failed.mockResolvedValue({ success: true, data: what === 'actions' ? [op] : [] });
    const view = render(<OutboxTab />);
    await settle();
    return view;
  };
  const press = async (name: string) => {
    const buttons = [...document.querySelectorAll('button')].filter((button) => button.textContent?.trim() === name);
    fire(buttons[0] ?? null, 'click'); // the question's own button comes before the list's
    await settle();
  };
  const said = (view: Awaited<ReturnType<typeof show>>) => view.container.textContent ?? '';

  // Breaks: Retry all is pressed, and nothing on the page says what became of the messages.
  it.each([
    [{ success: true, data: { retried: 2, connected: true, drained: { sent: 1, queued: 0, failed: 1 } } }, 'Retried 2 messages: 1 sent, 0 still queued, 1 failed.'],
    [{ success: true, data: { retried: 1, connected: false, drained: { sent: 0, queued: 1, failed: 0 } } }, 'Sending (SMTP) is offline — 1 message re-queued'],
    [{ success: false, error: 'No account is available.' }, 'No account is available.'],
    [{ success: true, data: { retried: 1, maybeSent: 1, connected: true, drained: { sent: 1, queued: 0, failed: 0 } } }, '0 failed. What may already have been sent was left alone'],
  ])('says what Retry all came to (%#)', async (answer, words) => {
    api.outbox.retryAll.mockResolvedValue(answer as never);
    const view = await show('sends');
    await press('Retry all');
    expect(said(view)).toContain(words);
    view.unmount();
  });

  // Breaks: failed messages are thrown away without a yes, or the waiting ones are counted in.
  it('discards the failed messages only after a yes, and says when it could not', async () => {
    api.outbox.discardAll.mockResolvedValue({ success: false } as never);
    const view = await show('sends');
    await press('Discard all');
    expect(document.body.textContent).toContain('Discard 2 failed messages?');
    await press('Keep them');
    expect(api.outbox.discardAll).not.toHaveBeenCalled();
    await press('Discard all');
    await press('Discard all');
    expect(api.outbox.discardAll).toHaveBeenCalledOnce();
    expect(said(view)).toContain('The messages could not be discarded.');
    view.unmount();
  });

  // Breaks: the same for actions the server refused: a button that does nothing and says nothing.
  it('does the same for failed actions', async () => {
    api.opQueue.retry.mockResolvedValue({ success: false } as never);
    api.opQueue.discardAll.mockResolvedValue({ success: false, error: 'No account is available.' } as never);
    const view = await show('actions');
    await press('Retry all');
    expect(said(view)).toContain('Retry failed');
    await press('Discard all');
    expect(document.body.textContent).toContain('Discard all 1 failed action?');
    await press('Keep them');
    expect(api.opQueue.discardAll).not.toHaveBeenCalled();
    await press('Discard all');
    await press('Discard all');
    expect(said(view)).toContain('No account is available.');
    view.unmount();
  });

  // Breaks: a Retry that failed again, or that waits for the connection, reads as sent.
  it.each([
    [{ outcome: 'failed', connected: true, lastError: null }, 'Still failing: send was rejected'],
    [{ outcome: 'queued', connected: false, lastError: null }, 'Sending (SMTP) is offline — message re-queued'],
  ])('says what the Retry of one message came to (%#)', async (data, words) => {
    api.outbox.retry.mockResolvedValue({ success: true, data } as never);
    const view = await show('sends');
    fire(view.byLabel('Retry send'), 'click');
    await settle();
    expect(said(view)).toContain(words);
    view.unmount();
  });

  // Breaks: a preview that cannot be read stays "loading" for ever.
  it('says when a message could not be loaded', async () => {
    api.outbox.get.mockRejectedValue(new Error('gone'));
    const view = await show('sends');
    fire(view.byLabel('Preview message'), 'click');
    await settle();
    expect(document.body.textContent).toContain('Could not load message');
    view.unmount();
  });
});
