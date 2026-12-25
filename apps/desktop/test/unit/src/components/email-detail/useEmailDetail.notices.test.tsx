// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmailDetailContext } from '../../../../../src/components/email-detail/types';
import { toldInNotices } from '../../../../helpers/action-notices';
import { render, settle, type Mounted } from '../../../../helpers/render';

import { email, TEN_AM } from './email-fixture';
import { readerStoreState } from './reader-store-fixture';

/**
 * What the open mail says when something could not be done (LT-083).
 *
 * What breaks if this file goes red: the failure is told in a system box again, which
 * stops the whole window until it is clicked, or it is not told at all.
 */

const detectSignature = vi.hoisted(() => vi.fn());
vi.mock('../../../../../src/services/ai-service', () => ({
  getDefaultProvider: () => null,
  getAIHealth: () => ({ healthy: true, reason: '' }),
  getCurrentUserEmail: (fallback: string) => fallback,
  buildPolishThreadContext: () => '',
  detectSignature,
  makeAICompletion: vi.fn(),
  loadAIFeatures: () => [],
}));
vi.mock('../../../../../src/services/ai-features', () => ({
  isConversationModeEnabled: () => false,
  isAutoChatViewEnabled: () => false,
  isAutoChatExtractEnabled: () => false,
}));

const FOLDERS = [
  { id: 'f1', path: 'INBOX', name: 'INBOX', specialUse: null },
  { id: 'f9', path: 'Papierkorb', name: 'Papierkorb', specialUse: '\\Trash' },
];
const trashed = (id: string) => email({ id, date: TEN_AM, tags: '|Papierkorb|read|', folderId: 'f9', contentType: 'html', rawBody: '<p>one</p>', cleanBody: 'one' });

const restoreFromTrash = vi.fn<(ids: string[]) => Promise<string[]>>();
const stateWith = (rows: EmailRecord[]) => ({
  ...readerStoreState(rows[0]!), emails: rows, threadEmails: rows, folders: FOLDERS, selectedFolderId: 'f9', activeAccountId: 'acct-a', restoreFromTrash,
});
let state = stateWith([trashed('a')]);
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(
    (select?: (s: typeof state) => unknown) => (select ? select(state) : state),
    { getState: () => state, setState: () => {} },
  ),
}));

const { useEmailDetail } = await import('../../../../../src/components/email-detail/hooks/useEmailDetail');

let latest: EmailDetailContext | null = null;
function Harness() {
  latest = useEmailDetail({ autoMarkRead: false });
  return null;
}

let mounted: Mounted | undefined;
let told: Awaited<ReturnType<typeof toldInNotices>>;
const save = vi.fn<(selector: unknown) => Promise<unknown>>();
const systemBox = vi.fn();
const open = async (...rows: EmailRecord[]) => {
  state = stateWith(rows);
  mounted = render(<Harness />);
  await settle();
};
const ctx = () => latest as unknown as {
  handleRestore: (id: string) => Promise<void>;
  handleDetectSignature: (email: unknown) => Promise<void>;
  handleSaveSignatureSelector: () => Promise<void>;
};

beforeEach(async () => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    drafts: { findForThread: async () => ({ success: false }) },
    agent: { getProposals: async () => ({ success: true, data: [] }) },
    ai: { getFirstSplit: async () => ({ success: false }) },
    signatures: { save },
  };
  vi.stubGlobal('alert', systemBox);
  told = await toldInNotices();
});
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  expect(systemBox).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('Restore from Trash in the open mail', () => {
  // Breaks: mail that stayed in Trash is taken for restored.
  it.each([
    [['a'], [], 'Could not restore 1 message. It remains in Trash. Try again.'],
    [['a', 'b', 'c'], ['a'], 'Could not restore 2 messages. They remain in Trash. Try again.'],
  ])('of %j with %j restored says how many are left there', async (ids, restored, sentence) => {
    restoreFromTrash.mockResolvedValue(restored);
    await open(...ids.map(trashed));
    await ctx().handleRestore('a');
    expect(restoreFromTrash).toHaveBeenCalledWith(ids);
    expect(told.mock.calls).toEqual([[sentence]]);
  });

  // Breaks: an answer that never comes leaves the user without a word; or a success is reported as a failure.
  it('says so when it fails as a whole, and nothing when it works', async () => {
    restoreFromTrash.mockRejectedValueOnce(new Error('gone')).mockResolvedValue(['a']);
    await open(trashed('a'));
    await ctx().handleRestore('a');
    expect(told.mock.calls).toEqual([['Could not restore the message. It remains in Trash. Try again.']]);
    await ctx().handleRestore('a');
    expect(told).toHaveBeenCalledTimes(1);
  });
});

describe('the signature of the open mail', () => {
  // Breaks: Detect signature does nothing on a plain-text mail, and does not say why.
  it('cannot be detected in plain text, and that is said', async () => {
    await open(trashed('a'));
    await ctx().handleDetectSignature({ id: 'a', contentType: 'text' });
    expect(told.mock.calls).toEqual([['Signature detection only works with HTML emails.']]);
    expect(detectSignature).not.toHaveBeenCalled();
  });

  // Breaks: a selector that was not saved is taken for saved.
  it('is saved, or the app says that it was not', async () => {
    detectSignature.mockResolvedValue({ htmlSelector: '.sig', sampleHtml: '<p>x</p>', confidence: 0.9 });
    save.mockRejectedValueOnce(new Error('locked')).mockResolvedValue({ success: true });
    await open(trashed('a'));
    await ctx().handleDetectSignature(trashed('a'));
    await settle();
    await ctx().handleSaveSignatureSelector();
    expect(told.mock.calls).toEqual([['Could not save the signature selector. Try again.']]);
    await ctx().handleSaveSignatureSelector();
    expect(told.mock.calls[1]).toEqual(['Signature selector saved.']);
  });
});
