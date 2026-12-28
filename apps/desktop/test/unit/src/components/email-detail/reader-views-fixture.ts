// The context EmailCard, ThreadList and ThreadChatView read, for suites that
// ask the three ways of showing a message the same question.
import type { EmailRecord } from '@sarvinbox/core';
import { vi } from 'vitest';

import type { EmailDetailContext } from '../../../../../src/components/email-detail/types';

import { chatFieldsFor } from './chat-context-fixture';

/** Everything open: the first card and every message below it. */
export function readerContext(threadEmails: EmailRecord[], over: Record<string, unknown> = {}): EmailDetailContext {
  return new Proxy(
    {
      displayEmail: threadEmails[0],
      threadEmails,
      duplicatesByEmailId: new Map(),
      isStarred: false,
      attachments: [],
      mainEmailExpanded: true,
      expandedThreads: new Set(threadEmails.map((each) => each.id)),
      showFullHeaders: false,
      showFullContent: new Set<string>(),
      showSignatures: new Set<string>(),
      showInlineReply: false,
      showInlineForward: false,
      replyingToEmail: null,
      forwardingEmail: null,
      chatViewActive: false,
      showAIView: false,
      loadingBodies: new Set<string>(),
      failedBodies: new Set<string>(),
      ...chatFieldsFor(threadEmails),
      ...over,
    } as Record<string, unknown>,
    { get: (target, key) => (key in target ? target[key as string] : vi.fn()) },
  ) as unknown as EmailDetailContext;
}
