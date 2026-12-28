// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, render } from '../../../helpers/render';

// The real conversion, counted: how often it runs is the user's typing speed.
const strip = vi.hoisted(() => ({ calls: vi.fn() }));
vi.mock('@sarvinbox/core/html-text', async (importOriginal) => {
  const real = await importOriginal<typeof import('@sarvinbox/core/html-text')>();
  return { ...real, stripHtmlTags: (html: string) => { strip.calls(html); return real.stripHtmlTags(html); } };
});

// What breaks if this suite goes red: closing the compose box stops producing a
// draft (or produces a stale one, or a duplicate). The user closes, opens
// Drafts, and the message is missing or is missing what they typed last.

const { decideCloseAction, savedDraftIdOf, useDraftAutosave } = await import('../../../../src/hooks/useDraftAutosave');
const { useEmailStore } = await import('../../../../src/store/email-store');
const { messagesDeleted } = await import('../../../../src/store/deleted-drafts');
const { useUnsentMessages } = await import('../../../../src/store/unsent-messages');

type Opts = Parameters<typeof useDraftAutosave>[0];
type Api = ReturnType<typeof useDraftAutosave>;

const base: Opts = { to: 'a@x.com', subject: 'Hi', body: '', htmlBody: '' };

function Probe({ opts, onApi }: { opts: Opts; onApi?: (api: Api) => void }) {
  const api = useDraftAutosave(opts);
  onApi?.(api);
  return null;
}

let save: ReturnType<typeof vi.fn>;
let del: ReturnType<typeof vi.fn>;
let nextId: number;

beforeEach(() => {
  nextId = 0;
  save = vi.fn(async () => ({ success: true, messageId: `<m${++nextId}@x>` }));
  del = vi.fn(async () => ({ success: true }));
  (window as any).electronAPI = { drafts: { save, delete: del } };
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

describe('useDraftAutosave — closing the compose box', () => {
  it('keeps local meeting evidence on close and when replacing the reopened draft', async () => {
    const startMs = Date.parse('2026-10-22T09:00:00Z');
    const calendarAvailability = { startMs, endMs: startMs + 3_600_000, checkedAt: startMs - 86_400_000, timeZone: 'UTC', durationMinutes: 30,
      calendarIds: ['local'], calendarNames: ['My calendar'], scope: 'local-only' as const, status: 'ready' as const,
      slots: [{ startMs, endMs: startMs + 1_800_000, label: 'Thu, 22 Oct, 09:00 UTC – 09:30' }] };
    const view = render(<Probe opts={{ ...base, body: calendarAvailability.slots[0].label, htmlBody: '<p>Meeting times</p>', accountId: 'work', calendarAvailability }} />);
    view.unmount(); await flush();
    expect(save.mock.calls[0][0]).toMatchObject({ accountId: 'work', calendarAvailability });

    const reopened = render(<Probe opts={{ ...base, body: 'Updated meeting', htmlBody: '<p>Updated meeting</p>', accountId: 'work', calendarAvailability,
      initialDraftMessageId: '<m1@x>', initialDraftUnsaved: true }} />);
    reopened.unmount(); await flush();
    expect(save.mock.calls[1][0]).toMatchObject({ accountId: 'work', calendarAvailability });
    expect(del).toHaveBeenCalledWith({ accountId: 'work', messageId: '<m1@x>', replacedBy: '<m2@x>' });
  });

  // Breaks: the core promise — close with content and a draft exists.
  it('saves on close', async () => {
    const view = render(<Probe opts={{ ...base, body: 'hello', htmlBody: '<p>hello</p>' }} />);
    view.unmount();
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toMatchObject({ body: 'hello' });
  });

  // Changed on purpose (gaps-10): the window used to name the sender, and named
  // the active account's address. Main reads it from the owning account now.
  // Breaks: a draft answering work mail says it is from the private address; or
  // the alias picked in it is forgotten.
  it('names the account and the alias it was written as, never an address of its own', async () => {
    const view = render(<Probe opts={{ ...base, body: 'hello', htmlBody: '<p>hello</p>', accountId: 'work', unsent: { mode: 'new', from: 'sales@work.test' } }} />);
    view.unmount();
    await flush();
    expect(save.mock.calls[0][0]).toMatchObject({ accountId: 'work', from: 'sales@work.test' });
    expect(save.mock.calls[0][0]).not.toHaveProperty('accountEmail');
  });

  // Breaks: another sender picked for a saved draft is lost when it closes.
  it('counts another sender as a change', async () => {
    const opened = { ...base, body: 'hello', htmlBody: '<p>hello</p>', initialDraftMessageId: '<old@x>' };
    const view = render(<Probe opts={opened} />);
    view.rerender(<Probe opts={{ ...opened, unsent: { mode: 'new', from: 'sales@work.test' } }} />);
    view.unmount();
    await flush();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ from: 'sales@work.test' }));
  });

  it('waits for the original forward files before saving on close', async () => {
    let complete!: (files: NonNullable<Opts['attachments']>) => void;
    const loading = new Promise<NonNullable<Opts['attachments']>>((resolve) => { complete = resolve; });
    const view = render(<Probe opts={{
      ...base, body: 'Please see the letter.', htmlBody: '<p>Please see the letter.</p>', attachments: [],
      prepareAttachments: async () => loading,
    }} />);
    view.unmount();
    await flush();
    expect(save).not.toHaveBeenCalled();

    complete([{ filename: 'letter.docx', content: 'YQ==', encoding: 'base64', size: 1, type: 'attachment' }]);
    await flush();
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0][0].attachments).toEqual([{ filename: 'letter.docx', content: 'YQ==' }]);
  });

  // Breaks: an empty new compose left an empty draft behind every time.
  it('does not save an empty compose', async () => {
    const view = render(<Probe opts={{ ...base, to: '', subject: '' }} />);
    view.unmount();
    await flush();
    expect(save).not.toHaveBeenCalled();
  });

  // Breaks: THE delay bug — closing while an autosave uploaded was skipped, so
  // everything typed after that autosave began was lost.
  it('closing during an in-flight save waits, then saves the latest content', async () => {
    let release!: () => void;
    save.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ success: true, messageId: '<first@x>' });
    }));
    vi.useFakeTimers();
    const view = render(<Probe opts={{ ...base, body: 'first', htmlBody: '<p>first</p>' }} />);
    // The 10s debounce fires and the autosave starts uploading.
    act(() => { vi.advanceTimersByTime(10_000); });
    vi.useRealTimers();
    expect(save).toHaveBeenCalledTimes(1);

    // The user keeps typing, then closes before the upload returns.
    view.rerender(<Probe opts={{ ...base, body: 'second', htmlBody: '<p>second</p>' }} />);
    view.unmount();
    await flush();
    expect(save).toHaveBeenCalledTimes(1);

    release();
    await flush();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0]).toMatchObject({ body: 'second' });
    // …and the first upload's draft is superseded, not left as a duplicate.
    expect(del).toHaveBeenCalledWith({ messageId: '<first@x>', accountId: undefined, replacedBy: '<m1@x>' });
  });

  describe('while a save takes long (a large file, a slow line)', () => {
    const typed = (text: string): Opts => ({ ...base, body: text, htmlBody: `<p>${text}</p>` });
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    /** The first pause starts an upload that hangs; then more is typed, and a second pause passes during it. */
    const pausedTwice = async () => {
      let answer!: (result: object) => void;
      save.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      vi.useFakeTimers();
      let api!: Api;
      const view = render(<Probe opts={typed('first')} onApi={(a) => { api = a; }} />);
      await tick(10_000);
      view.rerender(<Probe opts={typed('first and more')} onApi={(a) => { api = a; }} />);
      await tick(30_000);
      expect(save).toHaveBeenCalledTimes(1);
      return { view, discard: () => api.markDiscarded(), done: () => answer({ success: true, messageId: '<slow@x>' }), refused: () => answer({ success: false }) };
    };
    afterEach(() => vi.useRealTimers());

    // THE regression: the second save was passed over, and nothing asked for it
    // again. What was typed during the upload was in no draft, however long the
    // window stayed open.
    it('saves what was typed meanwhile as soon as it is done', async () => {
      const { done } = await pausedTwice();
      done();
      await tick(0);
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1][0]).toMatchObject({ body: 'first and more' });
      expect(del).toHaveBeenCalledExactlyOnceWith({ messageId: '<slow@x>', accountId: undefined, replacedBy: '<m1@x>' });
      // Once: with nothing new there is nothing to save.
      await tick(300_000);
      expect(save).toHaveBeenCalledTimes(2);
    });

    // THE regression: "Save draft" on closing then saw no save to wait for, was
    // passed over too, and the draft held the first words only.
    it('saves it when the window is closed meanwhile', async () => {
      const { view, done } = await pausedTwice();
      view.unmount();
      await tick(5_000);
      expect(save).toHaveBeenCalledTimes(1);
      done();
      await tick(0);
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1][0]).toMatchObject({ body: 'first and more' });
    });

    // Breaks: the upload fails after all, and the text waits for the next key press.
    it('tries once more when it fails', async () => {
      const { refused } = await pausedTwice();
      refused();
      await tick(0);
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1][0]).toMatchObject({ body: 'first and more' });
      expect(del).not.toHaveBeenCalled();
    });

    // Breaks: a message thrown away during the upload comes back as a draft.
    it('saves nothing more once the message was discarded', async () => {
      const { view, discard, done } = await pausedTwice();
      discard();
      view.unmount();
      done();
      await tick(300_000);
      expect(save).toHaveBeenCalledTimes(1);
      expect(del).toHaveBeenCalledExactlyOnceWith({ messageId: '<slow@x>', accountId: undefined });
    });
  });

  // Breaks: an opened, untouched draft re-saved on every close, minting a new
  // message-id each time (the "immortal draft" churn).
  it('does not re-save an opened draft closed unedited', async () => {
    const view = render(<Probe opts={{ ...base, body: 'old', htmlBody: '<p>old</p>', initialDraftMessageId: '<old@x>' }} />);
    view.unmount();
    await flush();
    expect(save).not.toHaveBeenCalled();
  });

  // Breaks (compose-4): a saved forward is written back flattened, and asks
  // whether to keep changes, just for being opened — the editor turns markup it
  // does not know into its own and reports that like an edit.
  it('does not take the editor\'s own rewriting of an opened draft for an edit', async () => {
    let api: Api | undefined;
    const opened = { ...base, body: 'note cell', htmlBody: '<p>note</p><table><tr><td>cell</td></tr></table>', initialDraftMessageId: '<old@x>' };
    const view = render(<Probe opts={opened} onApi={a => { api = a; }} />);
    view.rerender(<Probe opts={{ ...opened, htmlBody: '<p>note</p>\n<p>cell</p>' }} onApi={a => { api = a; }} />);
    expect(api!.closeAction()).toBe('keep');
    view.unmount();
    await flush();
    expect(save).not.toHaveBeenCalled();
  });

  // Breaks: typing in a long reopened forward gets slow, because the whole
  // message is read again as text for every key.
  it.each([['a new message', {}], ['an opened draft', { initialDraftMessageId: '<old@x>' }]])('does not read %s as text while it is being typed', (_name, over) => {
    const opts = { ...base, body: 'note', htmlBody: '<p>note</p>', ...over };
    const view = render(<Probe opts={opts} />);
    strip.calls.mockClear();
    document.dispatchEvent(new Event('keydown'));
    for (const typed of ['note 1', 'note 12', 'note 123']) view.rerender(<Probe opts={{ ...opts, body: typed, htmlBody: `<p>${typed}</p>` }} />);
    expect(strip.calls).not.toHaveBeenCalled();
    view.unmount();
  });

  // Breaks: making a word bold in an opened draft is thrown away on close,
  // because the text itself did not change.
  it('takes a formatting change for an edit once the user has done anything', async () => {
    const opened = { ...base, body: 'note', htmlBody: '<p>note</p>', initialDraftMessageId: '<old@x>' };
    const view = render(<Probe opts={opened} />);
    document.dispatchEvent(new Event('keydown'));
    view.rerender(<Probe opts={{ ...opened, htmlBody: '<p><strong>note</strong></p>' }} />);
    view.unmount();
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
  });

  // Breaks: text pasted into a draft that was saved with an empty body is taken
  // for the opened content and never saved.
  it('saves the first text put into an opened draft that had none', async () => {
    const opened = { ...base, initialDraftMessageId: '<old@x>' };
    const view = render(<Probe opts={opened} />);
    view.rerender(<Probe opts={{ ...opened, body: 'pasted', htmlBody: '<p>pasted</p>' }} />);
    view.unmount();
    await flush();
    expect(save.mock.calls[0]?.[0]).toMatchObject({ body: 'pasted' });
  });

  // Breaks: Undo-send reopens content newer than the last autosave; closing it
  // unedited skipped the save and the newest text never reached Drafts.
  it('saves an unsaved restore on close and replaces the draft it came from', async () => {
    const view = render(<Probe opts={{
      ...base, body: 'restored', htmlBody: '<p>restored</p>',
      initialDraftMessageId: '<old@x>', initialDraftUnsaved: true, accountId: 'acct-1',
    }} />);
    view.unmount();
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith({ messageId: '<old@x>', accountId: 'acct-1', replacedBy: '<m1@x>' });
  });

  // Breaks: discarding and then closing resurrected the discarded draft.
  it('does not save after discard', async () => {
    let api: Api | undefined;
    const view = render(<Probe opts={{ ...base, body: 'bye', htmlBody: '<p>bye</p>' }} onApi={a => { api = a; }} />);
    act(() => { api!.markDiscarded(); });
    view.unmount();
    await flush();
    expect(save).not.toHaveBeenCalled();
  });

  /** A composer whose autosave is uploading right now; `land` ends that upload. */
  const saving = async (opts: Partial<Opts> = {}) => {
    let api!: Api;
    let land!: (answer: unknown) => void;
    save.mockImplementationOnce(() => new Promise(resolve => { land = resolve; }));
    vi.useFakeTimers();
    const view = render(<Probe opts={{ ...base, body: 'text', htmlBody: '<p>text</p>', accountId: 'acct-1', ...opts }} onApi={a => { api = a; }} />);
    act(() => { vi.advanceTimersByTime(10_000); });
    vi.useRealTimers();
    expect(save).toHaveBeenCalledOnce();
    return { api, view, land: async (messageId = '<landed@x>') => { land({ success: true, messageId }); await flush(); } };
  };

  // Breaks (compose-10): Send pressed while the draft is being saved deletes that
  // draft. If the send then fails, the message is gone from everywhere.
  it('keeps the draft that lands after Send, and drops the one it replaces', async () => {
    const { api, view, land } = await saving({ initialDraftMessageId: '<old@x>', initialDraftUnsaved: true });
    act(() => { expect(api.markSent()).toBe('<old@x>'); });
    view.unmount();
    await land();
    expect(del.mock.calls).toEqual([[{ messageId: '<old@x>', accountId: 'acct-1', replacedBy: '<landed@x>' }]]);
    expect(save).toHaveBeenCalledOnce();
  });

  // Breaks: a discarded message comes back as a draft a moment later.
  it('removes the draft that lands after Discard', async () => {
    const { api, view, land } = await saving();
    act(() => { api.markDiscarded(); });
    view.unmount();
    await land();
    expect(del.mock.calls).toEqual([[{ messageId: '<landed@x>', accountId: 'acct-1' }]]);
  });

  // THE regression of W-3: a draft written in a conversation that a message went
  // out into was never offered there again. Saying so for the message being sent
  // itself would open it for a second send.
  it('tells the reader that a draft is there to go on with, but not of a message that went out', async () => {
    const draftSavedIn = vi.spyOn(useEmailStore.getState(), 'draftSavedIn').mockImplementation(() => undefined);
    const there = { threadId: 't-1', unsent: { mode: 'reply' as const, sourceEmailId: 'row-1' } };
    const kept = await saving(there);
    expect(draftSavedIn).not.toHaveBeenCalled();
    await kept.land();
    expect(draftSavedIn).toHaveBeenCalledExactlyOnceWith(['t-1']);
    expect(savedDraftIdOf(kept.api.composeId)).toBe('<landed@x>');
    kept.view.unmount();

    draftSavedIn.mockClear();
    save.mockClear();
    const sent = await saving(there);
    act(() => { sent.api.markSent(); });
    sent.view.unmount();
    await sent.land();
    expect(draftSavedIn).not.toHaveBeenCalled();
    expect(savedDraftIdOf('nobody')).toBeUndefined();
  });

  // Breaks: Undo right after a Send during a save leaves two drafts of one
  // message: the reopened composer does not know the one that landed meanwhile.
  it('goes on with the draft that landed when Undo reopens the message', async () => {
    const { api, view, land } = await saving();
    act(() => { api.markSent(); });
    view.unmount();
    let reopened!: Api;
    const again = render(<Probe opts={{ ...base, body: 'text', htmlBody: '<p>text</p>', accountId: 'acct-1', composeId: api.composeId, initialDraftUnsaved: true }} onApi={a => { reopened = a; }} />);
    await land();
    expect(reopened.composeId).toBe(api.composeId);
    act(() => { expect(reopened.markDiscarded()).toBe('<landed@x>'); });
    again.unmount();
  });

  // Breaks: Undo, then Discard, while the first save is still uploading: the
  // discarded message comes back as a draft.
  it('removes a draft that lands after the reopened message was thrown away', async () => {
    const { api, view, land } = await saving();
    act(() => { api.markSent(); });
    view.unmount();
    let reopened!: Api;
    const again = render(<Probe opts={{ ...base, composeId: api.composeId }} onApi={a => { reopened = a; }} />);
    act(() => { reopened.markDiscarded(); });
    again.unmount();
    await land();
    expect(del.mock.calls).toEqual([[{ messageId: '<landed@x>', accountId: 'acct-1' }]]);
  });
});

describe('useDraftAutosave — its draft deleted in the reader or the list', () => {
  // The box under a message goes off the screen with its draft; the popup window does not.
  const inline = { mode: 'reply' as const, inline: true };
  const opened = { ...base, body: 'old', htmlBody: '<p>old</p>', initialDraftMessageId: '<old@x>', accountId: 'acct-1', unsent: inline };
  const edited = { ...opened, body: 'new', htmlBody: '<p>new</p>' };
  const popup = (opts: Opts): Opts => ({ ...opts, unsent: undefined });

  /** The journal of unsent messages: what it holds, by compose id. */
  const withJournal = () => {
    const held = new Map<string, string>();
    (window as any).electronAPI.composeJournal = {
      keep: vi.fn(async (message: { composeId: string; htmlBody: string }) => { held.set(message.composeId, message.htmlBody); return { success: true }; }),
      forget: vi.fn(async (composeId: string) => { held.delete(composeId); return { success: true }; }),
      onKeepNow: vi.fn(),
    };
    return held;
  };
  const offers = () => useUnsentMessages.getState().changed;

  // Breaks: a draft the user edited and then deleted is back in Drafts a moment later,
  // or is offered as an unsent message after it was deleted for good.
  it('neither writes the deleted draft again nor keeps its text, once the deletion is final', async () => {
    const held = withJournal();
    const view = render(<Probe opts={opened} />);
    view.rerender(<Probe opts={edited} />);
    let ended!: (gone: boolean) => void;
    act(() => { ended = messagesDeleted(['<other@x>', undefined, '<old@x>']); });
    view.unmount();
    await flush();
    expect([...held.values()]).toEqual(['<p>new</p>']); // still on offer for Undo
    ended(true);
    await flush();
    expect(held.size).toBe(0);
    expect(save).not.toHaveBeenCalled();
  });

  // Breaks: Undo, or a delete main refused, brings the draft back with its old text,
  // and what was written since is in neither the draft nor the journal.
  it('keeps the text of a deletion that was undone or refused, and offers it', async () => {
    const held = withJournal();
    const before = offers();
    const view = render(<Probe opts={opened} />);
    view.rerender(<Probe opts={edited} />);
    let ended!: (gone: boolean) => void;
    act(() => { ended = messagesDeleted(['<old@x>']); });
    view.unmount();
    ended(false);
    await flush();
    expect([...held.values()]).toEqual(['<p>new</p>']);
    expect(offers()).toBe(before + 1);
    expect(save).not.toHaveBeenCalled(); // the restored draft is not written over
  });

  // Breaks: the message opened again within the Undo time loses its journal copy and
  // its next draft, because the composer it was opened from says "discarded" later.
  it('leaves the message alone when a composer has it open again', async () => {
    const held = withJournal();
    let api!: Api;
    const view = render(<Probe opts={opened} onApi={(a) => { api = a; }} />);
    view.rerender(<Probe opts={edited} onApi={(a) => { api = a; }} />);
    let ended!: (gone: boolean) => void;
    act(() => { ended = messagesDeleted(['<old@x>']); });
    view.unmount();
    const again = render(<Probe opts={{ ...edited, composeId: api.composeId, initialDraftUnsaved: true }} />);
    ended(true);
    await flush();
    expect(held.size).toBe(1);
    again.unmount();
    await flush();
    expect(save).toHaveBeenCalledOnce();
    expect(del).not.toHaveBeenCalledWith(expect.objectContaining({ messageId: '<m1@x>' }));
  });

  // Breaks: a deletion of other mail, or of the draft of another message, throws away what is being written.
  it('saves as always when other mail was deleted', async () => {
    const view = render(<Probe opts={opened} />);
    view.rerender(<Probe opts={edited} />);
    act(() => { messagesDeleted(['<other@x>']); messagesDeleted([null]); });
    view.unmount();
    await flush();
    expect(save).toHaveBeenCalledOnce();
  });

  // Breaks: text written after the draft was deleted is lost on closing.
  it('saves what was written after the deletion', async () => {
    const view = render(<Probe opts={opened} />);
    act(() => { messagesDeleted(['<old@x>']); });
    view.rerender(<Probe opts={edited} />);
    view.unmount();
    await flush();
    expect(save).toHaveBeenCalledOnce();
  });

  // Breaks: the popup window stays open when its draft is deleted from the list. Closed
  // later by something else, it threw away everything written since the last save.
  // Undone, refused or final makes no difference; nor for a box that outlived it.
  it.each([
    ['the popup, deletion still open to Undo', popup(opened), popup(edited), null],
    ['the popup, deletion final', popup(opened), popup(edited), true],
    ['a box under a message, deletion undone', opened, edited, false],
    ['a box under a message that outlived the deletion', opened, edited, true],
  ])('saves on closing: %s', async (_name, asOpened, asEdited, how) => {
    const view = render(<Probe opts={asOpened} />);
    view.rerender(<Probe opts={asEdited} />);
    let ended!: (gone: boolean) => void;
    act(() => { ended = messagesDeleted(['<old@x>']); });
    if (how !== null) { ended(how); await flush(); }
    view.unmount();
    await flush();
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]![0]).toMatchObject({ body: 'new' });
  });

  // Breaks: "Save draft" on a message whose saved copy was just deleted saves nothing,
  // because the text is the same as in the copy that is gone.
  it('saves after "Save draft" although nothing changed since the last save', async () => {
    let api!: Api;
    vi.useFakeTimers();
    const view = render(<Probe opts={popup(edited)} onApi={(a) => { api = a; }} />);
    view.rerender(<Probe opts={popup({ ...edited, body: 'newer', htmlBody: '<p>newer</p>' })} onApi={(a) => { api = a; }} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    vi.useRealTimers();
    expect(save).toHaveBeenCalledOnce();
    act(() => { api.saveChosen(); }); // nothing deleted: no second save of the same text
    act(() => { messagesDeleted(['<m1@x>']); });
    expect(api.closeAction()).toBe('ask');
    act(() => { api.saveChosen(); });
    view.unmount();
    await flush();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]![0]).toMatchObject({ body: 'newer' });
  });

  // Breaks: "Save draft" with the draft still there saves the same text a second time.
  it('does not save the same text again after "Save draft" when nothing was deleted', async () => {
    let api!: Api;
    const view = render(<Probe opts={popup(opened)} onApi={(a) => { api = a; }} />);
    act(() => { api.saveChosen(); });
    view.unmount();
    await flush();
    expect(save).not.toHaveBeenCalled();
  });

  // Breaks: the save that was running when the user deleted the draft puts it back, or,
  // with the deletion undone, the text it had just stored is thrown away.
  it.each([
    [true, { messageId: '<landed@x>' }], [false, { messageId: '<old@x>', replacedBy: '<landed@x>' }],
  ])('a draft that lands after the deletion goes the way of it (gone: %s)', async (gone, removed) => {
    let land!: (answer: unknown) => void;
    save.mockImplementationOnce(() => new Promise(resolve => { land = resolve; }));
    vi.useFakeTimers();
    const view = render(<Probe opts={opened} />);
    view.rerender(<Probe opts={edited} />);
    act(() => { vi.advanceTimersByTime(10_000); });
    vi.useRealTimers();
    let ended!: (gone: boolean) => void;
    act(() => { ended = messagesDeleted(['<old@x>']); });
    view.unmount();
    land({ success: true, messageId: '<landed@x>' });
    await flush();
    expect(del).not.toHaveBeenCalled(); // nothing goes before the deletion is final
    ended(gone);
    await flush();
    expect(save).toHaveBeenCalledOnce();
    expect(del.mock.calls).toEqual([[{ ...removed, accountId: 'acct-1' }]]);
  });
});

// Breaks: the close button asks about nothing (an empty compose), or silently
// closes over real work — the "pressed X and the mail is gone" report.
describe('useDraftAutosave — a message written without a pause', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Somebody who types a word every second. */
  const typing = (extra: Partial<Opts> = {}) => {
    let count = 0;
    const optsAt = (n: number): Opts => ({ ...base, ...extra, body: `text ${n}`, htmlBody: `<p>text ${n}</p>` });
    const view = render(<Probe opts={optsAt(0)} />);
    return async (seconds: number) => {
      for (let i = 0; i < seconds; i += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        count += 1;
        view.rerender(<Probe opts={optsAt(count)} />);
      }
    };
  };
  const pass = (seconds: number) => act(async () => { await vi.advanceTimersByTimeAsync(seconds * 1_000); });

  // Breaks: a page written in one go is in no draft: on the phone, or after this
  // computer is lost, there is nothing of it. Nor may every key be a save.
  it('is saved every 30 seconds, and 10 seconds after the last key', async () => {
    const type = typing();
    await type(29);
    expect(save).not.toHaveBeenCalled();
    await type(2);
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]![0]).toMatchObject({ body: 'text 29' });
    await type(28);
    expect(save).toHaveBeenCalledOnce();
    await type(3);
    expect(save).toHaveBeenCalledTimes(2);
    await pass(9);
    expect(save).toHaveBeenCalledTimes(2);
    await pass(1);
    expect(save).toHaveBeenCalledTimes(3);
    expect(save.mock.calls[2]![0]).toMatchObject({ body: 'text 62' });
  });

  // Breaks: a server that was away for a moment is asked again at every key, or never.
  it('tries a save that failed again after 30 seconds, not at every key', async () => {
    save.mockRejectedValueOnce(new Error('connection lost'));
    const type = typing();
    await type(31);
    expect(save).toHaveBeenCalledOnce();
    await type(25);
    expect(save).toHaveBeenCalledOnce();
    await type(7);
    expect(save).toHaveBeenCalledTimes(2);
  });

  // Breaks: a large file is uploaded again every 30 seconds for as long as somebody writes.
  it('with files keeps its two minutes between saves', async () => {
    const type = typing({ attachments: [{ filename: 'a.pdf', content: 'JVBERg==', contentType: 'application/pdf', size: 4, type: 'attachment' }] });
    await type(31);
    expect(save).toHaveBeenCalledOnce();
    await type(118);
    expect(save).toHaveBeenCalledOnce();
    await type(4);
    expect(save).toHaveBeenCalledTimes(2);
  });
});

describe('decideCloseAction', () => {
  it('discards without asking when there is nothing to keep', () => {
    expect(decideCloseAction({ hasContent: false, unchangedSinceOpened: false })).toBe('discard');
  });
  it('keeps an opened draft that was not changed, without asking', () => {
    expect(decideCloseAction({ hasContent: true, unchangedSinceOpened: true })).toBe('keep');
  });
  it('asks when there is work', () => {
    expect(decideCloseAction({ hasContent: true, unchangedSinceOpened: false })).toBe('ask');
  });
});

describe('useDraftAutosave — closeAction', () => {
  const actionFor = (opts: Opts, after?: Opts) => {
    let api: Api | undefined;
    const view = render(<Probe opts={opts} onApi={a => { api = a; }} />);
    if (after) view.rerender(<Probe opts={after} onApi={a => { api = a; }} />);
    const action = api!.closeAction();
    view.unmount();
    return action;
  };

  // Breaks: typing a new mail and pressing X would close without the question.
  it('asks for a new compose with content', () => {
    expect(actionFor({ ...base, body: 'hi', htmlBody: '<p>hi</p>' })).toBe('ask');
  });

  // Breaks: opening an empty compose and closing it would nag.
  it('discards an empty compose silently', () => {
    expect(actionFor({ ...base, to: '', subject: '' })).toBe('discard');
  });

  // Breaks: an auto-filled reply (recipient + "Re:" only) would nag on close.
  it('treats an untouched reply as empty', () => {
    expect(actionFor({ ...base, inReplyTo: '<p@x>' })).toBe('discard');
  });

  // Breaks: a reply whose words are only in the HTML body (plain mirror empty)
  // would close without the question and lose what was typed.
  it('counts text that is only in the HTML body as work', () => {
    expect(actionFor({ ...base, inReplyTo: '<p@x>', htmlBody: '<p>Thanks, <b>see you</b> then</p>' })).toBe('ask');
    expect(actionFor({ ...base, inReplyTo: '<p@x>', htmlBody: '<p>&lt;</p>' })).toBe('ask');
  });

  // Breaks: a reply the user only pressed Space or Enter in would nag on close
  // and save a blank draft. `&nbsp;` is whitespace, as the plain body's spaces
  // are; the old tag regex counted the entity's letters as typed text.
  it('treats an HTML body of only tags and non-breaking spaces as empty', () => {
    expect(actionFor({ ...base, inReplyTo: '<p@x>', body: ' ', htmlBody: '<p>&nbsp;</p><p><br></p>' })).toBe('discard');
  });

  // Breaks: peeking at a saved draft and closing it would nag, or — worse —
  // a "Discard" answer would delete a draft the user never touched.
  it('keeps an opened draft closed unchanged', () => {
    expect(actionFor({ ...base, body: 'old', htmlBody: '<p>old</p>', initialDraftMessageId: '<d@x>' })).toBe('keep');
  });

  // Breaks: edits to an opened draft would be closed over without the question.
  it('asks once an opened draft is edited', () => {
    const opened = { ...base, body: 'old', htmlBody: '<p>old</p>', initialDraftMessageId: '<d@x>' };
    expect(actionFor(opened, { ...opened, body: 'new', htmlBody: '<p>new</p>' })).toBe('ask');
  });

  // Breaks: an Undo-send restore (content newer than any saved draft) would
  // close silently and lose the newest text.
  it('asks for an unsaved restore even when unedited', () => {
    expect(actionFor({ ...base, body: 'r', htmlBody: '<p>r</p>', initialDraftMessageId: '<d@x>', initialDraftUnsaved: true })).toBe('ask');
  });
});

describe('useDraftAutosave — forward drafts', () => {
  const forward: Opts = { to: '', subject: 'Fwd: Hi', subjectPrefilled: true, body: '', htmlBody: '' };

  // Breaks: an untouched forward (only the automatic "Fwd:" subject) would ask
  // on close and leave an empty draft behind.
  it('does not count the prefilled subject as work', () => {
    let api: Api | undefined;
    const view = render(<Probe opts={forward} onApi={a => { api = a; }} />);
    expect(api!.closeAction()).toBe('discard');
    view.unmount();
    expect(save).not.toHaveBeenCalled();
  });

  // Breaks: choosing who to forward to, then closing, would lose the forward.
  it('counts recipients as work', () => {
    let api: Api | undefined;
    const view = render(<Probe opts={{ ...forward, to: 'b@x.com' }} onApi={a => { api = a; }} />);
    expect(api!.closeAction()).toBe('ask');
    view.unmount();
  });

  // Breaks: the draft would hold only the note — reopened from Drafts, the
  // forwarded message is gone.
  it('writes what composeForSave shapes, while change detection reads the editor', async () => {
    const composeForSave = vi.fn((note: string) => `${note}<p>original</p>`);
    const view = render(<Probe opts={{ ...forward, to: 'b@x.com', body: 'FYI', htmlBody: '<p>FYI</p>', composeForSave }} />);
    view.unmount();
    await flush();
    expect(composeForSave).toHaveBeenCalledWith('<p>FYI</p>');
    expect(save.mock.calls[0][0]).toMatchObject({
      subject: 'Fwd: Hi',
      // The text part says all of it too: some mail apps show nothing else.
      body: 'FYI\n\noriginal',
      htmlBody: '<p>FYI</p><p>original</p>',
    });
  });

  // Breaks: the draft of a forwarded encrypted message is saved without that
  // message while it is still being opened, and is all that is left of it.
  it('waits for a message that is still being opened, and saves nothing when it does not open', async () => {
    let opened = (_html: string) => { /* set below */ };
    const composeForSave = vi.fn(() => new Promise<string>((resolve) => { opened = resolve; }));
    render(<Probe opts={{ ...forward, to: 'b@x.com', body: 'FYI', htmlBody: '<p>FYI</p>', composeForSave }} />).unmount();
    await flush();
    expect(save).not.toHaveBeenCalled();
    opened('<p>FYI</p><p>secret</p>');
    await flush();
    expect(save.mock.calls[0][0]).toMatchObject({ htmlBody: '<p>FYI</p><p>secret</p>' });

    save.mockClear();
    render(<Probe opts={{ ...forward, to: 'b@x.com', body: 'FYI', htmlBody: '<p>FYI</p>', composeForSave: () => Promise.reject(new Error('locked')) }} />).unmount();
    await flush();
    expect(save).not.toHaveBeenCalled();
  });
});

describe('useDraftAutosave — attachments', () => {
  const pdf = { filename: 'invoice.pdf', content: 'JVBERg==', contentType: 'application/pdf', size: 4, type: 'attachment' };
  const withBody: Opts = { ...base, body: 'see attached', htmlBody: '<p>see attached</p>' };

  // Breaks: THE regression — the draft is saved without its files, so it
  // reopens (and is sent) missing them.
  it('saves the attached files with the draft', async () => {
    const view = render(<Probe opts={{ ...withBody, attachments: [pdf] }} />);
    view.unmount();
    await flush();
    expect(save.mock.calls[0][0].attachments).toEqual([
      { filename: 'invoice.pdf', content: 'JVBERg==', contentType: 'application/pdf' },
    ]);
  });

  // Breaks: attaching a file to an opened draft is not an edit, so the close
  // keeps the old draft and the new file is lost.
  it('counts adding a file to an opened draft as an edit', () => {
    let api: Api | undefined;
    const opened: Opts = { ...withBody, initialDraftMessageId: '<d@x>' };
    const view = render(<Probe opts={opened} onApi={a => { api = a; }} />);
    view.rerender(<Probe opts={{ ...opened, attachments: [pdf] }} onApi={a => { api = a; }} />);
    expect(api!.closeAction()).toBe('ask');
    view.unmount();
  });

  // Breaks: reopening a draft with a file and closing it untouched nags — or
  // re-saves it, minting a new copy every time it is looked at.
  it('keeps an opened draft whose files are unchanged', () => {
    let api: Api | undefined;
    const view = render(<Probe opts={{ ...withBody, initialDraftMessageId: '<d@x>', attachments: [pdf] }} onApi={a => { api = a; }} />);
    expect(api!.closeAction()).toBe('keep');
    view.unmount();
  });

  // Breaks: a mail with only an attachment (nothing typed yet) is discarded
  // silently on close — the file the user picked is gone.
  it('counts an attached file as work on its own', () => {
    let api: Api | undefined;
    const view = render(<Probe opts={{ ...base, to: '', subject: '', attachments: [pdf] }} onApi={a => { api = a; }} />);
    expect(api!.closeAction()).toBe('ask');
    view.unmount();
  });

  // Breaks: opening a forward of a mail with attachments and closing it at once
  // asks the question and leaves a draft behind — the files were loaded FOR
  // the user, not chosen by them.
  it('does not count prefilled files as work', () => {
    let api: Api | undefined;
    const forward: Opts = { to: '', subject: 'Fwd: Hi', subjectPrefilled: true, body: '', htmlBody: '', attachments: [pdf], attachmentsPrefilled: true };
    const view = render(<Probe opts={forward} onApi={a => { api = a; }} />);
    expect(api!.closeAction()).toBe('discard');
    view.unmount();
    expect(save).not.toHaveBeenCalled();
  });
});

describe('useDraftAutosave — encrypted drafts', () => {
  const opened: Opts = { ...base, body: 'secret', htmlBody: '<p>secret</p>', initialDraftMessageId: '<old@x>', accountId: 'acct-1' };

  // Breaks: the composer's encrypt flag never reaches the save, so the draft of an encrypted message is stored in the clear.
  it('asks main to encrypt the draft when the message will go encrypted', async () => {
    const view = render(<Probe opts={{ ...base, body: 'secret', htmlBody: '<p>secret</p>', encrypt: true }} />);
    view.unmount();
    await flush();
    expect(save.mock.calls[0][0]).toMatchObject({ pgp: { encrypt: true } });
  });

  // Breaks: every ordinary draft is sent to the encrypter too.
  it('asks for nothing when the message is not encrypted', async () => {
    const view = render(<Probe opts={{ ...base, body: 'hello', htmlBody: '<p>hello</p>' }} />);
    view.unmount();
    await flush();
    expect(save.mock.calls[0][0].pgp).toBeUndefined();
  });

  // Breaks: turning encryption on leaves the plaintext copy saved before it on the server until the next edit — forever, if there is none.
  it('replaces a plaintext draft once encryption is turned on, even unedited', async () => {
    const view = render(<Probe opts={opened} />);
    view.rerender(<Probe opts={{ ...opened, encrypt: true }} />);
    view.unmount();
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toMatchObject({ pgp: { encrypt: true } });
    expect(del).toHaveBeenCalledWith({ messageId: '<old@x>', accountId: 'acct-1', replacedBy: '<m1@x>' });
  });

  // Breaks: reopening an encrypted draft re-saves it on every close (the immortal-draft churn) —
  // the lock turns on a moment after the draft opens, while the composer's defaults load.
  it('does not re-save an encrypted draft reopened unedited', async () => {
    const encryptedOpen: Opts = { ...opened, initialDraftEncrypted: true };
    const view = render(<Probe opts={encryptedOpen} />);
    view.rerender(<Probe opts={{ ...encryptedOpen, encrypt: true }} />);
    view.unmount();
    await flush();
    expect(save).not.toHaveBeenCalled();
  });

  // Breaks: a refused save (the draft could not be encrypted) counts as saved, so the content is never saved at all.
  it('does not count a refused save as saved', async () => {
    save.mockResolvedValueOnce({ success: false, error: 'The draft could not be encrypted, so it was not saved' });
    vi.useFakeTimers();
    const view = render(<Probe opts={{ ...base, body: 'secret', htmlBody: '<p>secret</p>', encrypt: true }} />);
    act(() => { vi.advanceTimersByTime(10_000); });
    vi.useRealTimers();
    await flush();
    expect(del).not.toHaveBeenCalled();

    // Closing tries again rather than treating the content as already stored.
    view.unmount();
    await flush();
    expect(save).toHaveBeenCalledTimes(2);
  });
});
