import { AI_REQUEST_TIMEOUT_CODE, UserFacingError } from '@sarvinbox/core';
import { describe, expect, it } from 'vitest';

import { INBOX_AGENT_FAILURE_MESSAGE, inboxAgentFailureMessage } from '../../../../electron/services/inbox-assistant-failure';

// CASA 6.2.1: what a failed Inbox Agent request may tell the window (its
// answer, its last activity line, the run saved in the chat). What breaks if
// this fails: a provider's reply, a mailbox's or a database's error text is
// shown (and saved in the chat), or a sentence written for the user is lost.

const SENTINEL = 'sentinel-provider-body {"error":"bad key sk-sentinel"}';

describe('inboxAgentFailureMessage', () => {
  // Breaks: the agent's own guidance ("Choose accounts…") turns into a generic line.
  it('keeps a sentence written for the user', () => {
    expect(inboxAgentFailureMessage(new UserFacingError('Choose up to ten connected accounts.'))).toBe('Choose up to ten connected accounts.');
  });

  // Breaks: a provider's error body is shown, or the user loses the reason a
  // provider call failed (bad key, out of credits).
  it('answers the AI classifier\'s sentence for a provider call that failed', () => {
    const unauthorized = Object.assign(new Error(`AI API error (401): ${SENTINEL}`), { status: 401 });
    const answer = inboxAgentFailureMessage(unauthorized);
    expect(answer).not.toContain('sentinel');
    expect(answer).not.toBe(INBOX_AGENT_FAILURE_MESSAGE);
    expect(answer).toMatch(/AI provider|API key/i);
  });

  // Breaks: the AI client's own time limit reads as an unknown failure.
  it('answers the AI timeout sentence for the AI client\'s time limit', () => {
    const timeout = Object.assign(new Error(`timed out after 120000 ms ${SENTINEL}`), { code: AI_REQUEST_TIMEOUT_CODE });
    expect(inboxAgentFailureMessage(timeout)).toBe('The AI provider timed out.');
  });

  // Breaks: an offline machine reads as an unknown failure, or its text is shown.
  it('answers a fixed sentence for a recognised network failure', () => {
    const offline = Object.assign(new Error(`getaddrinfo ENOTFOUND ${SENTINEL}`), { code: 'ENOTFOUND' });
    const answer = inboxAgentFailureMessage(offline);
    expect(answer).not.toContain('sentinel');
    expect(answer).not.toBe(INBOX_AGENT_FAILURE_MESSAGE);
  });

  // Breaks: an unrecognised error (a database's, a bug's) is shown as it is.
  it('answers the fixed sentence for anything else', () => {
    expect(inboxAgentFailureMessage(new Error(SENTINEL))).toBe(INBOX_AGENT_FAILURE_MESSAGE);
    expect(inboxAgentFailureMessage(SENTINEL)).toBe(INBOX_AGENT_FAILURE_MESSAGE);
    expect(inboxAgentFailureMessage(undefined)).toBe(INBOX_AGENT_FAILURE_MESSAGE);
  });
});
