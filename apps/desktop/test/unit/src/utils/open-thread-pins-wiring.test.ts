// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { describe, expect, it, vi } from 'vitest';

import '../../../../src/components/email-detail/utils';
import '../../../../src/services/image-cache';
import '../../../../src/utils/email-security';
import { useEmailStore } from '../../../../src/store/email-store';
import { openMessages } from '../../../../src/utils/open-messages';

/**
 * The open thread reaches every per-message memo.
 *
 * What breaks if this goes red: the List view freeze comes back. A memo made
 * without the open-thread pins, or a store that no longer tells the registry
 * which thread is open, lets a long reply chain push its own messages out of
 * the memo on every render, and every render recomputes all of them: 3.3 s
 * per view switch and 2.2 s per star on a 56-message chain.
 */

// Hoisted above the imports. Recorded as the modules load: the suite clears mock calls before each test.
const made = vi.hoisted(() => [] as Array<{ pins?: unknown }>);
vi.mock('../../../../src/utils/message-memo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/utils/message-memo')>();
  const createMessageMemo: typeof actual.createMessageMemo = (options) => {
    made.push(options);
    return actual.createMessageMemo(options);
  };
  return { ...actual, createMessageMemo };
});

describe('the open-thread pins, wired', () => {
  // Breaks: one of the four memos (security verdicts, image walks, quote and
  // signature strips) is made without pins and thrashes on a long thread.
  it('gives every per-message memo the shared open-thread pins', () => {
    expect(made).toHaveLength(4);
    for (const options of made) expect(options.pins).toBe(openMessages);
  });

  // Breaks: the store's open thread never reaches the registry, so nothing is
  // pinned however the memos are made.
  it('pins the thread the email store opens, and lets it go when it closes', () => {
    const thread = [{ id: 'wired-1' }, { id: 'wired-2' }] as unknown as EmailRecord[];

    useEmailStore.setState({ threadEmails: thread });
    expect(openMessages.has('wired-1')).toBe(true);
    expect(openMessages.has('wired-2')).toBe(true);

    useEmailStore.setState({ threadEmails: [] });
    expect(openMessages.has('wired-1')).toBe(false);
  });
});
