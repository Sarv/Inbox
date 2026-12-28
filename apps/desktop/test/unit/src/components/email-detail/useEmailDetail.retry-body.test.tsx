// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { EmailDetailContext } from '../../../../../src/components/email-detail/types';
import { cleanup, render, settle } from '../../../../helpers/render';

import { email } from './email-fixture';
import { readerStoreState, type ReaderStoreState } from './reader-store-fixture';

/** The reader's one "Try again", handed to the card, the list and the chat. */
vi.mock('../../../../../src/services/ai-service', () => ({
  getDefaultProvider: () => null,
  getCurrentUserEmail: (fallback: string) => fallback,
  buildPolishThreadContext: () => '',
  detectSignature: vi.fn(),
}));
vi.mock('../../../../../src/services/ai-features', () => ({
  isConversationModeEnabled: () => false,
  isAutoChatViewEnabled: () => false,
}));

let state: ReaderStoreState;
type Patch = Partial<ReaderStoreState>;
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(
    (select?: (s: ReaderStoreState) => unknown) => (select ? select(state) : state),
    {
      getState: () => state,
      setState: (patch: Patch | ((s: ReaderStoreState) => Patch)) => {
        state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
      },
    },
  ),
}));

const { useEmailDetail } = await import('../../../../../src/components/email-detail/hooks/useEmailDetail');

beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    drafts: { findForThread: async () => ({ success: false }) },
    agent: { getProposals: async () => ({ success: true, data: [] }) },
    ai: { getFirstSplit: async () => ({ success: false }) },
  };
});
afterEach(cleanup);

// Breaks: "Try again" does nothing in the list. The fetch skips an id that has
// already failed, so the failure must be forgotten BEFORE it is asked again.
it('forgets this message\'s failure, keeps the others, then fetches', async () => {
  const stuck = email({ id: 'm1', rawBody: '', cleanBody: '' });
  state = { ...readerStoreState(stuck), failedBodies: new Set(['m1', 'other']) };
  let failedWhenAsked: Set<string> | null = null;
  state.fetchEmailBody.mockImplementation(() => { failedWhenAsked = state.failedBodies; });
  let ctx: EmailDetailContext | null = null;
  function Harness() {
    ctx = useEmailDetail();
    return null;
  }
  render(<Harness />);
  await settle();
  expect(state.fetchEmailBody).not.toHaveBeenCalled(); // it failed before, so nothing asks by itself

  ctx!.retryBody('m1');

  expect(state.fetchEmailBody.mock.calls).toEqual([['m1']]);
  expect(failedWhenAsked).toEqual(new Set(['other']));
});

// Breaks: "Download message" saves a file the window put together from the few
// fields it has (no attachments, headers running into the text), or asks the
// wrong account for the original.
it.each([
  ['the row\'s own account', { accountId: 'second' }, 'second'],
  ['the account the thread was read from', {}, 'third'],
])('leaves saving a message to main, from %s', async (_case, over, account) => {
  const saveMessage = vi.fn(async () => ({ success: true }));
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.emails = { saveMessage };
  const message = { ...email({ id: 'm1' }), ...over };
  state = { ...readerStoreState(message), threadAccountId: 'third' } as ReaderStoreState;
  let ctx: EmailDetailContext | null = null;
  function Harness() {
    ctx = useEmailDetail();
    return null;
  }
  render(<Harness />);
  await settle();
  const link = vi.spyOn(document, 'createElement');

  ctx!.handleDownloadEmail(message);
  ctx!.handleDownloadEmail(null);
  await settle();

  expect(saveMessage.mock.calls).toEqual([['m1', account]]);
  expect(link).not.toHaveBeenCalledWith('a');
  link.mockRestore();
});
