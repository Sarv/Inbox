// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import type { EmailStore } from '../../../../src/store/types';
import { buildThreads } from '../../../../src/utils/thread-utils';
import { setQuietElectronAPI } from '../../../helpers/mail-window';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(1_000) });

/**
 * What the store itself does with the inbox views: which view is read again
 * after a change in Settings, and how the arrow keys walk the sections.
 *
 * What breaks if this file goes red: a changed inbox type shows in Inbox but not
 * in All Inboxes (or closes the view the user is in), or the keys stop at the
 * end of a section.
 */

let useEmailStore: Awaited<typeof import('../../../../src/store/email-store')>['useEmailStore'];
let fresh: EmailStore;
const reads = { loadAllEmails: vi.fn(), loadEmails: vi.fn(async () => {}), loadAllSections: vi.fn(async () => {}), refreshInboxView: vi.fn(async () => {}) };
const row = (id: string, over: Record<string, unknown> = {}) => ({ id, threadId: `t-${id}`, date: 1, tags: '|INBOX|', ...over });
const settings = (type: string) => localStorage.setItem('sarvinbox-settings', JSON.stringify({ inboxType: type }));

beforeEach(async () => {
  setQuietElectronAPI({});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  localStorage.clear();
  ({ useEmailStore } = await import('../../../../src/store/email-store'));
  fresh ??= { ...useEmailStore.getState() };
  Object.values(reads).forEach((read) => read.mockClear());
  useEmailStore.setState({
    ...fresh, ...reads, activeAccountId: 'work', accounts: [{ id: 'work' }, { id: 'home' }],
    folders: [{ id: 'f-inbox', path: 'INBOX' }, { id: 'f-sent', path: 'Sent' }], sectionData: { old: { emails: [row('x')] } }, sectionScope: 'old',
  } as never);
});
afterEach(() => { useEmailStore.setState(fresh); vi.restoreAllMocks(); });
const read = () => Object.fromEntries(Object.entries(reads).map(([name, mock]) => [name, mock.mock.calls.length]).filter(([, calls]) => calls));

describe('after a change in Settings', () => {
  // Breaks: the new inbox type shows only after the view is opened again, in one
  // of the two inboxes; or the rows of the old sections are shown under the
  // names of the new ones, which use the same ids.
  it.each<[string, Record<string, unknown>, Record<string, number>]>([
    ['Inbox', { selectedFolderId: 'f-inbox' }, { loadAllSections: 1 }],
    ['All Inboxes', { selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' }, { loadAllSections: 1 }],
    ['All Email', { selectedFolderId: null, selectedVirtualFolder: 'virtual-all' }, { loadAllEmails: 1 }],
    ['another folder', { selectedFolderId: 'f-sent' }, { loadEmails: 1 }],
    ['Starred', { selectedFolderId: null, selectedVirtualFolder: 'virtual-starred' }, {}],
    ['no view', { selectedFolderId: null }, {}],
  ])('reads %s again, once', (_name, view, expected) => {
    settings('unread_first');
    useEmailStore.setState(view as never);
    useEmailStore.getState().reloadInboxSettings();
    expect(read()).toEqual(expected);
    expect(useEmailStore.getState()).toMatchObject({ inboxType: 'unread_first', sectionData: {}, sectionScope: null });
  });

  // Breaks: a search, a category or Snoozed is replaced by the inbox behind it.
  it.each([{ searchQuery: 'offer' }, { viewingAICategory: 'invoice' }, { viewingSnoozed: true }])('leaves %o on screen', (view) => {
    settings('unread_first');
    useEmailStore.setState({ selectedFolderId: 'f-inbox', ...view } as never);
    useEmailStore.getState().reloadInboxSettings();
    expect(read()).toEqual({});
    expect(useEmailStore.getState().inboxType).toBe('unread_first');
  });
});

describe('the keys in the sections', () => {
  const sections = [{ id: 's0', filter: 'none' }, { id: 's1', filter: 'important_unread' }, { id: 's2', filter: 'starred' }, { id: 's3', filter: 'everything_else' }];
  const data = (emails: ReturnType<typeof row>[], total: number) => ({ emails, threads: buildThreads(emails as never), offset: 0, hasMore: false, total, loading: false });
  const view = { inboxType: 'priority_first', inboxSections: sections, sectionScope: null, sectionData: { s1: data([row('a', { tags: '|INBOX|important|' })], 1), s3: data([row('b', { date: 3 }), row('c', { date: 2 })], 40) }, emails: [] };

  // Breaks: the arrow keys stop at the end of a section, in one of the two
  // inboxes. (What the reader says beside them: reader-place.test.ts.)
  it.each([['Inbox', { selectedFolderId: 'f-inbox' }], ['All Inboxes', { selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' }]])('walk all of them in %s', (_name, open) => {
    useEmailStore.setState({ ...view, ...open } as never);
    expect(useEmailStore.getState().getNavigationThreads().map((each) => each.threadId)).toEqual(['t-a', 't-b', 't-c']);
  });

  // Breaks: in a section opened full size the keys walk the rows of all sections.
  it('walk the one list where it is one list', () => {
    useEmailStore.setState({ ...view, selectedFolderId: 'f-inbox', viewingSection: 'everything_else', emails: [row('a'), row('b')], emailsTotal: 300 } as never);
    expect(useEmailStore.getState().getNavigationThreads()).toHaveLength(2);
  });
});
