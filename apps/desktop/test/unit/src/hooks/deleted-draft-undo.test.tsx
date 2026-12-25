// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMailWindow, mail, MAILBOX_FOLDERS } from '../../../helpers/mail-window';
import { act, cleanup, render } from '../../../helpers/render';

/**
 * The real store and the real autosave around one saved draft, open under the message
 * it answers. Deleting that draft closes its composer at once, but the delete can still
 * be undone or refused: what was written since the last save must outlive that.
 */
const OPENED = 'old text';
const WRITTEN = 'old text and twenty new lines';
const seed = () => [
  mail('received', 't', '|INBOX|read|'),
  mail('draft', 't', '|Drafts|draft|read|', { fromAddress: 'me@example.test', rawBody: `<p>${OPENED}</p>`, cleanBody: OPENED }),
];
createMailWindow(seed());
const { useEmailStore } = await import('../../../../src/store/email-store');
const { useUnsentMessages } = await import('../../../../src/store/unsent-messages');
const { useDraftAutosave } = await import('../../../../src/hooks/useDraftAutosave');
const { UNDO_DELETE_MS } = await import('../../../../src/store/slices/email-actions-slice');

function Composer({ text }: { text: string }) {
  useDraftAutosave({
    to: 'ann@example.test', subject: 'Re', inReplyTo: '<received@example.test>', initialDraftMessageId: '<draft@example.test>',
    accountId: 'acct-1', body: text, htmlBody: `<p>${text}</p>`, unsent: { mode: 'reply', inline: true },
  });
  return null;
}
/** As the reader: the box is there for as long as the draft is in the conversation. */
function Reader({ text }: { text: string }) {
  return useEmailStore((s) => s.threadEmails.some((e) => e.id === 'draft')) ? <Composer text={text} /> : null;
}

let win: ReturnType<typeof createMailWindow>;
let journal: Map<string, string>;
let save: ReturnType<typeof vi.fn>;
const store = () => useEmailStore.getState();
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

/** The draft open and written in, its newest text in the journal and not yet in the draft. */
const writing = async () => {
  render(<Reader text={OPENED} />).rerender(<Reader text={WRITTEN} />);
  await pass(1_200);
  expect([...journal.values()]).toEqual([`<p>${WRITTEN}</p>`]);
};

beforeEach(() => {
  vi.useFakeTimers();
  window.alert = vi.fn();
  win = createMailWindow(seed());
  journal = new Map();
  const api = (window as any).electronAPI;
  save = api.drafts.save = vi.fn(async () => ({ success: true, messageId: '<new@x>' }));
  api.composeJournal.keep = vi.fn(async (m: { composeId: string; htmlBody: string }) => { journal.set(m.composeId, m.htmlBody); return { success: true }; });
  api.composeJournal.forget = vi.fn(async (id: string) => { journal.delete(id); return { success: true }; });
  useEmailStore.setState({
    folders: MAILBOX_FOLDERS, selectedFolderId: 'f-Drafts', selectedVirtualFolder: null, emails: seed(), threadEmails: seed(), searchQuery: '',
    searchResults: [], sectionData: {}, selectedEmailId: 'draft', activeAccountId: 'acct-1', pendingDeletes: [], accounts: [],
  } as never);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const draftRow = () => win.box.messages.find((row) => row.id === 'draft')!;

describe('a draft deleted while it is written in', () => {
  // Breaks: Undo brings the draft back with its old text, and everything written since
  // the last save is in neither the draft nor the journal.
  it('Undo keeps what was written, and offers it', async () => {
    const offers = useUnsentMessages.getState().changed;
    await writing();
    await act(async () => { await store().deleteEmail('draft'); });
    await act(async () => { await store().undoDelete('draft'); });
    expect(draftRow().tags).toContain('|Drafts|');
    expect([...journal.values()]).toEqual([`<p>${WRITTEN}</p>`]);
    expect(useUnsentMessages.getState().changed).toBe(offers + 1);
    expect(save).not.toHaveBeenCalled();
  });

  // Breaks: the same loss, when main refuses the delete, or the Undo of it, or the
  // message turned out to be gone from the server already.
  it.each([
    ['a refused delete', () => win.emails.moveToTrash.mockResolvedValue({ success: false, error: 'Could not delete.' } as never), false],
    ['an Undo that failed', () => win.emails.undoDelete.mockResolvedValue({ success: false } as never), true],
    ['an Undo of a message main no longer holds', () => win.emails.moveToTrash.mockResolvedValue({ success: false, gone: true } as never), true],
  ])('%s keeps what was written', async (_name, arrange, undone) => {
    arrange();
    await writing();
    // Undo pressed before main has answered, too.
    const deleting = store().deleteEmail('draft');
    if (undone) await act(async () => { await store().undoDelete('draft'); });
    await act(async () => { await deleting; });
    await pass(UNDO_DELETE_MS);
    expect([...journal.values()]).toEqual([`<p>${WRITTEN}</p>`]);
  });

  // Breaks: a draft deleted for good is offered back as an unsent message, or comes
  // back in Drafts. Until the offer of Undo ends, its text is still there.
  it('a delete that goes through takes the text with it, once Undo is no longer on offer', async () => {
    await writing();
    await act(async () => { await store().deleteEmail('draft'); });
    await pass(UNDO_DELETE_MS - 100);
    expect(journal.size).toBe(1);
    await pass(200);
    expect(journal.size).toBe(0);
    expect(draftRow().tags).toContain('|Trash|');
    expect(save).not.toHaveBeenCalled();
  });

  // Breaks: the bulk delete, which offers no Undo: a refused one loses the text, one
  // that went through leaves it on offer.
  it.each([[true, 0], [false, 1]])('a bulk delete ends with main\'s answer (accepted: %s)', async (accepted, left) => {
    if (!accepted) win.emails.bulkAction.mockResolvedValue({ success: false, error: 'No.' } as never);
    await writing();
    await act(async () => { await store().bulkRemoveEmails(['draft'], 'delete'); });
    await pass(0);
    expect(journal.size).toBe(left);
    expect(save).not.toHaveBeenCalled();
  });
});
