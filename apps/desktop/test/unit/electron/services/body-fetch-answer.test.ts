import { createDeferredFetchError, createQueueFullError } from '@sarvinbox/core';
import { describe, expect, it } from 'vitest';

import { bodyFetchFailureFlags, fetchErrorLooksGone } from '../../../../electron/services/body-fetch-answer';

// The window's two body-fetch decisions, made in main since 1.5.4 (CASA 6.2.1:
// the answer carries flags, never the error's words). These pin the same
// wordings the renderer used to match on, so moving the decision lost nothing.
describe('bodyFetchFailureFlags', () => {
  // Breaks: a folder that would not open, or an email cooling down after
  // timeouts, is parked as body-less for the session instead of retried.
  it('flags the engine deferral as retryable', () => {
    expect(bodyFetchFailureFlags(createDeferredFetchError('3 consecutive timeouts'))).toEqual({ retryable: true });
    expect(bodyFetchFailureFlags(createDeferredFetchError('folder "INBOX" would not open'))).toEqual({ retryable: true });
  });

  // Breaks: a fetch shed to make room for a user-started one is remembered as a failure.
  it('flags a fetch shed from a full queue as retryable', () => {
    expect(bodyFetchFailureFlags(createQueueFullError())).toEqual({ retryable: true });
  });

  // Breaks: the skip list stops doing its job, and a dead row is retried on
  // every open; or a deferral is handed to the deletion reconcile.
  it('flags nothing for a real failure, and never both at once', () => {
    expect(bodyFetchFailureFlags(new Error('IMAP authentication failed'))).toEqual({});
    expect(bodyFetchFailureFlags(new Error('Body fetch timeout'))).toEqual({});
    expect(bodyFetchFailureFlags(undefined)).toEqual({});
    // A deferral whose reason happens to say "moved" is still only retryable.
    expect(bodyFetchFailureFlags(createDeferredFetchError('mailbox moved mid-fetch'))).toEqual({ retryable: true });
  });

  // Breaks: a message deleted or moved on the server is never reconciled.
  it('flags a reply that reads like the message left the folder as maybe gone', () => {
    expect(bodyFetchFailureFlags(new Error('Message not found: UID 42 in INBOX'))).toEqual({ maybeGone: true });
    // "No message found" does not contain "not found": the same as the old words, no more.
    expect(bodyFetchFailureFlags(new Error('No message found for UID 42'))).toEqual({});
  });
});

describe('fetchErrorLooksGone', () => {
  it('recognises the wordings that ask for a reconcile, in any case', () => {
    for (const text of ['Not Found', 'message deleted', 'MOVED to Archive', 'no such message', 'Invalid UID']) {
      expect(fetchErrorLooksGone(new Error(text))).toBe(true);
    }
  });

  it('is false for an unrelated error and for a value with no message', () => {
    expect(fetchErrorLooksGone(new Error('Body fetch timeout'))).toBe(false);
    expect(fetchErrorLooksGone({ message: 42 })).toBe(false);
    expect(fetchErrorLooksGone(null)).toBe(false);
    expect(fetchErrorLooksGone('not found')).toBe(false);
  });
});
