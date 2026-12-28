// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, cleanup, render } from '../../../helpers/render';

// What breaks if this file fails: the text typed in the last seconds is not on
// this computer when the app quits, or typing writes to disk all the time.

vi.mock('../../../../src/store/email-store', () => ({ useEmailStore: () => ({ imapConfig: { username: 'me@x.com' } }) }));

const { useDraftAutosave } = await import('../../../../src/hooks/useDraftAutosave');
const { isOnScreen, keepOpenMessages, keepableHtml } = await import('../../../../src/hooks/useUnsentJournal');
const { useUnsentMessages } = await import('../../../../src/store/unsent-messages');

type Opts = Parameters<typeof useDraftAutosave>[0];
type Api = ReturnType<typeof useDraftAutosave>;
let api: Api;
function Composer({ opts }: { opts: Partial<Opts> }) {
  api = useDraftAutosave({ to: 'a@x.com', subject: 'Hi', body: '', htmlBody: '', ...opts });
  return null;
}

const keep = vi.fn();
const forget = vi.fn();
const onKeepNow = vi.fn();
const save = vi.fn();
const typed = (text: string, over: Partial<Opts> = {}): Partial<Opts> => ({ body: text, htmlBody: `<p>${text}</p>`, ...over });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const kept = () => keep.mock.calls.map(([message]) => message.htmlBody);
const file = (name: string) => ({ filename: name, content: 'YQ==', size: 1, type: 'attachment' });

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  vi.clearAllMocks();
  keep.mockResolvedValue({ success: true });
  forget.mockResolvedValue({ success: true });
  save.mockImplementation(async () => ({ success: true, messageId: '<m@x>' }));
  useUnsentMessages.setState({ notice: null, changed: 0 });
  (window as any).electronAPI = { composeJournal: { keep, forget, onKeepNow }, drafts: { save, delete: vi.fn(async () => ({ success: true })) } };
});
afterEach(async () => {
  cleanup();
  await pass(0);
  vi.useRealTimers();
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('keeping a message while it is written', () => {
  // Breaks (compose-10): five seconds of typing without a pause are on no disk
  // yet when the app quits; or every key writes.
  it('writes at a pause, and every five seconds when there is none', async () => {
    const view = render(<Composer opts={typed('0')} />);
    for (let i = 1; i <= 24; i += 1) { // 12 s of typing, a key every half second
      await pass(500);
      view.rerender(<Composer opts={typed(String(i))} />);
    }
    expect(kept()).toHaveLength(2);
    await pass(1_000);
    expect(kept()).toHaveLength(3);
    expect(kept().at(-1)).toBe('<p>24</p>');
    await pass(5_000);
    expect(kept()).toHaveLength(3); // nothing new to write
  });

  // Breaks: an option, a file or an address still being typed is missing after a restart.
  it('writes everything of it, files by name only', async () => {
    render(<Composer opts={typed('x', {
      cc: 'c@x.com', bcc: 'b@x.com', accountId: 'work', threadId: 't-1', initialDraftMessageId: '<old@x>', initialDraftUnsaved: true,
      encrypt: true, attachments: [file('a.pdf')],
      unsent: { mode: 'reply', inline: true, sourceEmailId: 'e-1', followUp: { afterSeconds: 60 }, pendingTo: 'late@x.com', pendingCc: 'no address yet' },
    })} />);
    await pass(1_000);
    expect(keep).toHaveBeenCalledExactlyOnceWith({
      composeId: api.composeId, rev: expect.any(Number), mode: 'reply', inline: true, sourceEmailId: 'e-1', followUp: { afterSeconds: 60 },
      to: 'a@x.com, late@x.com', cc: 'c@x.com', bcc: 'b@x.com', subject: 'Hi', htmlBody: '<p>x</p>', attachments: [{ filename: 'a.pdf', size: 1 }],
      accountId: 'work', threadId: 't-1', encrypt: true, calendarAvailability: undefined, draftMessageId: '<old@x>',
    });
  });

  // Breaks: an empty window, or a draft only looked at, is offered as unsent work.
  it('writes nothing for an empty message or an opened draft', async () => {
    render(<Composer opts={{ to: '', subject: '' }} />);
    render(<Composer opts={typed('old', { initialDraftMessageId: '<old@x>' })} />);
    await pass(5_000);
    expect(keep).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
  });

  // Breaks: text the user deleted again comes back at the next start.
  it('forgets a message that was emptied again', async () => {
    const view = render(<Composer opts={typed('x', { to: '', subject: '' })} />);
    await pass(1_000);
    view.rerender(<Composer opts={{ to: '', subject: '' }} />);
    await pass(1_000);
    expect(forget).toHaveBeenCalledExactlyOnceWith(api.composeId);
  });

  // Breaks: main cannot tell which words a draft save covered, and drops the newer ones.
  it('names its state when the draft is saved, and a newer one after it', async () => {
    const view = render(<Composer opts={typed('x')} />);
    await pass(10_000);
    const [{ composeId, rev }] = keep.mock.calls[0];
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ composeId, journalRev: rev }));
    view.rerender(<Composer opts={typed('xy')} />);
    await pass(1_000);
    expect(keep.mock.calls[1][0].rev).toBeGreaterThan(rev);
  });
});

describe('how a message ends', () => {
  // Breaks (lifecycle-1): text typed in the last second before the window closes is not kept.
  it('is kept at once when its composer closes, before the draft is saved', async () => {
    const view = render(<Composer opts={typed('x')} />);
    view.unmount();
    await pass(0);
    expect(kept()).toEqual(['<p>x</p>']);
    expect(keep.mock.invocationCallOrder[0]).toBeLessThan(save.mock.invocationCallOrder[0]);
    expect(isOnScreen(api.composeId)).toBe(false);
  });

  // Breaks: a crash between Send and the outbox loses the message, or the sent one is written again.
  it('is kept once more when it is sent, and never after', async () => {
    const view = render(<Composer opts={typed('x')} />);
    act(() => { api.markSent(); });
    expect(kept()).toEqual(['<p>x</p>']);
    view.unmount();
    await pass(10_000);
    expect(keep).toHaveBeenCalledOnce();
    expect(forget).not.toHaveBeenCalled();
  });

  // Breaks: a discarded message is offered again at the next start.
  it('is forgotten when it is discarded', async () => {
    render(<Composer opts={typed('x')} />);
    act(() => { api.markDiscarded(); });
    await pass(10_000);
    expect(forget).toHaveBeenCalledExactlyOnceWith(api.composeId);
    expect(keep).not.toHaveBeenCalled();
  });

  // Breaks: a draft that could not be saved on closing is only offered at the next start, unseen until then.
  it.each([['refused', async () => ({ success: false })], ['failed', async () => { throw new Error('x'); }]])('is offered back when its draft %s on closing', async (_how, answer) => {
    save.mockImplementation(answer as never);
    const view = render(<Composer opts={typed('x')} />);
    await pass(10_000);
    expect(useUnsentMessages.getState().changed).toBe(0); // still on screen
    view.unmount();
    await pass(0);
    expect(useUnsentMessages.getState().changed).toBe(1);
  });
});

describe('a message that cannot be kept', () => {
  // Breaks: the user believes the text is safe, or is told at every pause.
  it('is said once, with the reason, and makes the last-moment save fail', async () => {
    keep.mockResolvedValue({ success: false, error: 'No key store.' });
    const view = render(<Composer opts={typed('x')} />);
    await pass(1_000);
    expect(useUnsentMessages.getState().notice).toBe('No key store. Save it as a draft before you close the app.');
    useUnsentMessages.getState().dismissNotice();
    view.rerender(<Composer opts={typed('xy')} />);
    await pass(1_000);
    expect(useUnsentMessages.getState().notice).toBeNull();
    await expect(keepOpenMessages()).resolves.toBe(false);
    // The next try works: asked again although nothing was typed since.
    keep.mockResolvedValue({ success: true });
    await expect(keepOpenMessages()).resolves.toBe(true);
  });

  // Breaks (lifecycle-1): main asks before the window closes and nobody
  // answers for the composers, so the words since the last pause are gone.
  it('answers when main asks, with the words typed a moment ago', async () => {
    render(<Composer opts={typed('just now')} />);
    expect(onKeepNow).toHaveBeenCalled();
    const asked = onKeepNow.mock.calls.at(-1)![0] as () => Promise<boolean>;
    await expect(act(() => asked())).resolves.toBe(true);
    expect(kept()).toEqual(['<p>just now</p>']);
  });

  // Breaks: a main process that does not answer ends as an unhandled error, or as "kept".
  it('counts a failed call as not kept', async () => {
    keep.mockRejectedValue(new Error('gone'));
    render(<Composer opts={typed('x')} />);
    await expect(act(() => keepOpenMessages())).resolves.toBe(false);
  });

  // Breaks: quitting asks about messages that are safe.
  it('is not what an app without open messages has', async () => {
    await expect(keepOpenMessages()).resolves.toBe(true);
  });
});

describe('a draft with files', () => {
  // Breaks (compose-10): every pause uploads all the files again.
  it('is uploaded at most every two minutes, while its text is kept at each pause', async () => {
    const view = render(<Composer opts={typed('0', { attachments: [file('big.zip')] })} />);
    await pass(10_000);
    expect(save).toHaveBeenCalledTimes(1);
    view.rerender(<Composer opts={typed('1', { attachments: [file('big.zip')] })} />);
    await pass(119_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(kept()).toEqual(['<p>0</p>', '<p>1</p>']);
    await pass(1_000);
    expect(save).toHaveBeenCalledTimes(2);
    // Closing does not wait for the two minutes.
    view.rerender(<Composer opts={typed('2', { attachments: [file('big.zip')] })} />);
    view.unmount();
    await pass(0);
    expect(save).toHaveBeenCalledTimes(3);
  });

  it('without files is saved ten seconds after each pause', async () => {
    const view = render(<Composer opts={typed('0')} />);
    await pass(10_000);
    view.rerender(<Composer opts={typed('1')} />);
    await pass(10_000);
    expect(save).toHaveBeenCalledTimes(2);
  });
});

// Breaks: megabytes of pasted pictures are written at every pause, or are left out without a word.
it('leaves out pasted pictures only when there are too many, and says so', () => {
  const small = '<p>a</p><img src="data:image/png;base64,AAAA">';
  expect(keepableHtml(small)).toEqual({ htmlBody: small });
  const large = `<p>a</p><img src="data:image/png;base64,${'A'.repeat(2_000_000)}"><img src="cid:logo">`;
  expect(keepableHtml(large)).toEqual({ htmlBody: '<p>a</p><img src=""><img src="cid:logo">', picturesLeftOut: true });
});

describe('a message meant to be encrypted, while nothing says whether it can be', () => {
  // Breaks (gaps-2): the answer to an encrypted mail is written to the mail
  // server in the clear, because the settings had not loaded yet.
  it('is kept sealed, and saved as a draft only once that is known', async () => {
    const view = render(<Composer opts={typed('secret', { meantEncrypted: true })} />);
    await pass(11_000);
    expect(keep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ htmlBody: '<p>secret</p>', encrypt: true }));
    expect(save).not.toHaveBeenCalled();

    view.rerender(<Composer opts={typed('secret', { encrypt: true })} />);
    await pass(10_000);
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pgp: { encrypt: true } }));
  });

  // Breaks: closed at that moment, the message is in no draft and nobody says so.
  it('is offered back when its composer closes before that', async () => {
    const view = render(<Composer opts={typed('secret', { meantEncrypted: true })} />);
    const before = useUnsentMessages.getState().changed;
    view.unmount();
    await pass(0);
    expect(save).not.toHaveBeenCalled();
    expect(keep).toHaveBeenCalledWith(expect.objectContaining({ encrypt: true }));
    expect(useUnsentMessages.getState().changed).toBe(before + 1);
  });
});
