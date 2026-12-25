import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_FAILED_BODIES,
  isRetryableBodyFetchAnswer,
  mayBeGoneFromServer,
  withFailedBody,
} from '../../../../src/store/body-fetch-failures';

// Changed deliberately (CASA 6.2.1): these decisions used to be made here from
// the error's WORDS ('queue full', 'body fetch deferred', 'not found', …),
// which meant the server's reply had to reach the window. Main now makes them
// where the error is (electron/services/body-fetch-answer.ts, whose test keeps
// every wording these tests used to pin) and sends two flags. These read them.

// `failedBodies` is a permanent-for-the-session skip list: every later fetch
// attempt for an id in it is dropped. So a retryable error landing in there is
// exactly the "Unable to load email content" that only an app restart clears.
describe('isRetryableBodyFetchAnswer', () => {
  // Breaks: a deferred or shed fetch is parked instead of retried.
  it('is true only when main flags the answer retryable', () => {
    expect(isRetryableBodyFetchAnswer({ retryable: true })).toBe(true);
  });

  // Breaks: the skip list stops doing its job — an endless retry loop on a
  // genuinely dead row is what it was introduced to stop.
  it('is false without the flag, whatever else the answer says', () => {
    expect(isRetryableBodyFetchAnswer({})).toBe(false);
    expect(isRetryableBodyFetchAnswer({ retryable: false, maybeGone: true })).toBe(false);
    expect(isRetryableBodyFetchAnswer(undefined)).toBe(false);
    expect(isRetryableBodyFetchAnswer(null)).toBe(false);
  });
});

describe('mayBeGoneFromServer', () => {
  // Breaks: a message deleted elsewhere is never reconciled out of the list.
  it('is true when main flags the message as maybe gone', () => {
    expect(mayBeGoneFromServer({ maybeGone: true })).toBe(true);
  });

  // Breaks: a defer that read as "gone" would hand a live message to the
  // deletion reconcile. The two must not overlap even if both flags arrive.
  it('never fires on a retryable answer', () => {
    expect(mayBeGoneFromServer({ retryable: true, maybeGone: true })).toBe(false);
  });

  it('is false without the flag and for no answer at all', () => {
    expect(mayBeGoneFromServer({})).toBe(false);
    expect(mayBeGoneFromServer(undefined)).toBe(false);
  });
});

/**
 * The real store's fetchEmailBody against a scripted emails:fetchBody answer:
 * the flags decide, and the sentence beside them is never read.
 */
describe('fetchEmailBody decides from the answer flags', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  async function run(answer: unknown, opts: { throws?: boolean } = {}) {
    const fetchBody = vi.fn(async () => {
      if (opts.throws) throw new Error('ipc broke');
      return answer;
    });
    vi.stubGlobal('window', { electronAPI: { emails: { fetchBody } } });
    const { createEmailsSlice } = await import('../../../../src/store/slices/emails-slice');
    const syncEmails = vi.fn(async () => {});
    const state: Record<string, any> = {
      loadingBodies: new Set(), failedBodies: new Set(),
      emails: [{ id: 'e1', rawBody: null, folderId: 'f1', accountId: 'a1' }],
      threadEmails: [], searchResults: [], sectionData: {},
      folders: [{ id: 'f1', path: 'INBOX' }], selectedFolderId: 'f1', viewAccountId: 'a1', syncEmails,
    };
    const set = (patch: Record<string, any>) => { Object.assign(state, patch); };
    const slice = createEmailsSlice(set as any, (() => state) as any, {} as any);
    await slice.fetchEmailBody('e1');
    return { state, syncEmails };
  }

  // Breaks: a just-moved or deferred email shows "Unable to load email content"
  // until restart (transient condition treated as permanent).
  it('leaves a retryable failure free to be asked again', async () => {
    const { state, syncEmails } = await run({ success: false, error: 'Queue full', retryable: true, maybeGone: true });
    expect(state.failedBodies.has('e1')).toBe(false);
    expect(syncEmails).not.toHaveBeenCalled();
    expect(state.loadingBodies.has('e1')).toBe(false);
  });

  // Breaks: a dead row is fetched again on every render (retry loop), and a
  // sentence that merely says "not found" starts a reconcile without the flag.
  it('parks a permanent failure without reconciling unless maybeGone is set', async () => {
    const { state, syncEmails } = await run({ success: false, error: 'Email not found' });
    expect(state.failedBodies.has('e1')).toBe(true);
    expect(syncEmails).not.toHaveBeenCalled();
  });

  // Breaks: a message deleted on the server stays in the list forever, or the
  // trouble banner comes up for a sync the user never asked for (`automatic`).
  it('parks a maybe-gone failure and asks the guarded folder sync to reconcile', async () => {
    const { state, syncEmails } = await run({ success: false, error: 'Could not load this message\'s content.', maybeGone: true });
    expect(state.failedBodies.has('e1')).toBe(true);
    expect(syncEmails).toHaveBeenCalledWith({ folders: ['INBOX'], automatic: true });
  });

  // Breaks: a failed IPC call (no answer, so no flags) loops forever.
  it('parks the email when the IPC call itself throws', async () => {
    const { state, syncEmails } = await run(undefined, { throws: true });
    expect(state.failedBodies.has('e1')).toBe(true);
    expect(syncEmails).not.toHaveBeenCalled();
    expect(state.loadingBodies.has('e1')).toBe(false);
  });
});

describe('withFailedBody', () => {
  it('returns a NEW set containing the id (zustand needs a fresh reference)', () => {
    // Mutating in place would leave the UI showing a stale spinner/error state.
    const before = new Set(['a']);
    const after = withFailedBody(before, 'b');
    expect(after).not.toBe(before);
    expect(before.has('b')).toBe(false);
    expect([...after]).toEqual(['a', 'b']);
  });

  it('drops the older half once the cap is reached, keeping the newest', () => {
    // Unbounded growth on a long session is a leak; evicting the OLDEST half is
    // also what lets a long-ago failure be retried again.
    const full = new Set(Array.from({ length: MAX_FAILED_BODIES }, (_, i) => `e${i}`));
    const after = withFailedBody(full, 'fresh');
    expect(after.size).toBe(MAX_FAILED_BODIES / 2 + 1);
    expect(after.has('fresh')).toBe(true);
    expect(after.has('e0')).toBe(false);                              // oldest evicted
    expect(after.has(`e${MAX_FAILED_BODIES - 1}`)).toBe(true);        // newest kept
  });

  it('is idempotent for an id already remembered', () => {
    const after = withFailedBody(new Set(['a']), 'a');
    expect([...after]).toEqual(['a']);
  });
});
