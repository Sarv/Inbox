import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bodyUpdateActions } from '../../../../src/store/body-updates';

/**
 * Texts main has stored (`body:fetched`), shown in the rows that are on screen.
 *
 * What breaks if this goes red: new mail and the first Inbox of an account stay without
 * their preview lines until the user goes to another folder and back; or a first download
 * draws the lists again for every message of it.
 */
const row = (id: string, over: Record<string, unknown> = {}) => ({ id, threadId: `t-${id}`, tags: '|INBOX|', date: 1_000, fromName: 'Sender', fromAddress: 's@example.com', ...over });
const text = (id: string, over: Record<string, unknown> = {}) => ({ id, rawBody: `<p>${id}</p>`, cleanBody: `Text of ${id}`, contentType: 'html', bodyEmpty: false, ...over });

const setup = (over: Record<string, unknown> = {}) => {
  const state: Record<string, any> = { emails: [], threadEmails: [], searchResults: [], sectionData: {}, loadingBodies: new Set<string>(), ...over };
  const set = vi.fn((patch: Record<string, unknown>) => { Object.assign(state, patch); });
  const actions = bodyUpdateActions(set as never, (() => state) as never);
  const note = (...bodies: unknown[]) => bodies.forEach((body) => actions.noteStoredBody(body as never));
  return { state, set, note, show: actions.showStoredBodies };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('texts stored by a download the list did not ask for', () => {
  // Breaks: one of the four places a message is shown in keeps its empty second line.
  it('reach every row that shows the message, and only those', () => {
    const other = row('b');
    const { state, note } = setup({
      emails: [row('a'), other], threadEmails: [row('a')], searchResults: [row('a')], sectionData: { today: { emails: [row('a')], total: 7 }, older: { emails: [other] }, empty: {} },
    });
    const { older } = state.sectionData;
    note(text('a'));
    vi.runAllTimers();
    for (const shown of [state.emails[0], state.threadEmails[0], state.searchResults[0], state.sectionData.today.emails[0]]) {
      expect(shown).toMatchObject({ id: 'a', threadId: 't-a', cleanBody: 'Text of a', rawBody: '<p>a</p>', contentType: 'html' });
    }
    expect(state.sectionData.today.total).toBe(7);
    expect(state.sectionData.today.threads[0].emails[0].cleanBody).toBe('Text of a');
    // The row beside it is the same object, or every text that comes in draws the whole list again.
    expect(state.emails[1]).toBe(other);
    expect(state.sectionData.older).toBe(older);
  });

  // Breaks: the sync took the server's word that a mail has no files (or one too many), and the
  // paperclip stays wrong until the list is read again.
  it('bring the files that were found in them, and keep what a row knows when they say nothing of files', () => {
    const files = { hasAttachments: true, attachmentCount: 1, attachmentNames: '["Report.pdf"]', attachmentSizes: '[9]' };
    const none = { hasAttachments: false, attachmentCount: 0, attachmentNames: '', attachmentSizes: '[]' };
    const lists = { emails: [row('a', none), row('b', files), row('c', files)], sectionData: { today: { emails: [row('a', none)] } } };
    const { state, note } = setup(lists);
    note(text('a', { ...files, tags: '|other|' }), text('b', none), text('c'));
    vi.runAllTimers();
    for (const shown of [state.emails[0], state.sectionData.today.emails[0]]) expect(shown).toMatchObject({ ...files, tags: '|INBOX|' });
    expect(state.emails[1]).toMatchObject({ cleanBody: 'Text of b', ...none });
    expect(state.emails[2]).toMatchObject({ cleanBody: 'Text of c', ...files });
  });

  // Breaks: the list is drawn again hundreds of times during a first download, and the window stutters.
  it('are drawn together, and not at all when no list shows them', () => {
    const { state, set, note } = setup({ emails: Array.from({ length: 50 }, (_, i) => row(`m${i}`)) });
    note(...Array.from({ length: 50 }, (_, i) => text(`m${i}`)));
    expect(set).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(set).toHaveBeenCalledTimes(1);
    expect(state.emails.every((email: { cleanBody?: string }) => email.cleanBody)).toBe(true);

    note(text('of another folder'));
    vi.runAllTimers();
    expect(set).toHaveBeenCalledTimes(1);

    note(text('m0', { cleanBody: 'again' })); // a later text starts a new wait
    vi.runAllTimers();
    expect(state.emails[0].cleanBody).toBe('again');
  });

  // Breaks: a row keeps its loading mark, or the fetch of the visible rows ends with their text still waiting.
  it('can be shown at once, and stop the rows from counting as loading', () => {
    const { state, set, note, show } = setup({ emails: [row('a')], loadingBodies: new Set(['a', 'b']) });
    show();
    expect(set).not.toHaveBeenCalled();
    note(text('a'));
    show();
    expect(state.emails[0].cleanBody).toBe('Text of a');
    expect([...state.loadingBodies]).toEqual(['b']);
    vi.runAllTimers();
    expect(set).toHaveBeenCalledTimes(1); // the wait ended with it
  });

  // Breaks: news without a text empties a row that has one.
  it('leave the rows alone when there is no text in the news', () => {
    const { state, set, note } = setup({ emails: [row('a', { cleanBody: 'kept' })] });
    note(undefined, {}, { id: 'a' }, { id: 'a', rawBody: '' }, { rawBody: 'x' });
    vi.runAllTimers();
    expect(set).not.toHaveBeenCalled();
    expect(state.emails[0].cleanBody).toBe('kept');
  });
});
