// @vitest-environment happy-dom
import { PGP_UNLOCK_THEN_RETRY_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OutboxTab } from '../../../../../src/components/settings/OutboxTab';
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
  it('surfaces a rejected reschedule instead of throwing', async () => {
    api.smtp.rescheduleSend.mockRejectedValue(new Error('SendQueue not initialized'));
    const view = await openReschedule();

    fire(view.all('button').find((button) => button.textContent?.includes('Tomorrow morning')) ?? null, 'click');
    await settle();

    expect(view.container.textContent).toContain('SendQueue not initialized');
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
  it('badges a send mid-transmission as sending, not queued', async () => {
    const view = await show([row({ status: 'executing' })]);
    expect(view.container.textContent).toContain('Sending');
    view.unmount();
  });

  it('badges a backing-off send with its attempt count', async () => {
    const view = await show([row({ retryCount: 2, lastError: 'connection reset' })]);
    expect(view.container.textContent).toContain('Retrying (2)');
    view.unmount();
  });

  it('badges a dead-lettered send as failed', async () => {
    const view = await show([row({ status: 'failed', retryCount: 5, lastError: 'mailbox unavailable' })]);
    expect(view.container.textContent).toContain('Failed');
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
  const failedOp = { id: 9, accountId: 'acct-2', type: 'move', folderPath: 'INBOX', uid: 3, status: 'failed', retryCount: 5, lastError: 'NO', createdAt: 1_700_000_000, data: { targetFolder: 'Archive' } };

  const show = async () => {
    api.outbox.list.mockResolvedValue({ success: true, data: [failedSend, scheduled] });
    api.opQueue.failed.mockResolvedValue({ success: true, data: [failedOp] });
    const view = render(<OutboxTab />);
    await settle();
    return view;
  };
  const accept = () => {
    const confirmButton = [...document.querySelectorAll('button')].find((b) => /^(Discard|Cancel message)$/.test(b.textContent ?? ''));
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

  // Breaks: a delete queued by Message-ID alone (a discarded Gmail draft with
  // no Drafts UID) shows its internal negative key as "UID -2814…".
  it('shows a failed delete queued by Message-ID without a UID', async () => {
    api.outbox.list.mockResolvedValue({ success: true, data: [] });
    api.opQueue.failed.mockResolvedValue({ success: true, data: [
      { ...failedOp, id: 7, type: 'delete', folderPath: 'Drafts', uid: -281474976710655 },
      { ...failedOp, id: 8 },
    ] });
    const view = render(<OutboxTab />);
    await settle();
    expect(view.container.textContent).toContain('delete · by Message-ID');
    expect(view.container.textContent).not.toContain('UID -');
    expect(view.container.textContent).toContain('move · UID 3');
    view.unmount();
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
