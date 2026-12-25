import { AI_REQUEST_TIMEOUT_CODE, UserFacingError } from '@sarvinbox/core';
import { describe, expect, it } from 'vitest';

import { aiProviderFailureSentence, noteAIProviderError } from '../../../../electron/services/ai-provider-failure';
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

  // Breaks: with the AI server down the user is told to check their internet connection; or a
  // mail server that is down is called the AI provider.
  it.each([
    ['nothing answers', new Error('net::ERR_CONNECTION_REFUSED'), 'Could not reach the AI provider (network issue). Check your connection and try again.'],
    ['a Wi-Fi sign-in page answers', new Error('net::ERR_CERT_AUTHORITY_INVALID'), 'Could not connect to the AI provider securely, so nothing was sent. A Wi-Fi sign-in page or a security program on this network can cause this. Check your connection and try again.'],
    ['a gateway answers', Object.assign(new Error('bad gateway'), { status: 502 }), 'The AI provider is temporarily unavailable (gateway error).'],
  ])('names the AI provider when %s in its place', (_what, error, sentence) => {
    const elsewhere = inboxAgentFailureMessage(new Error(error.message));
    expect(elsewhere).not.toMatch(/AI provider/);
    noteAIProviderError(error);
    expect(inboxAgentFailureMessage(error)).toBe(sentence);
  });

  // Breaks: with a model server on this computer stopped, the user is told to check the internet
  // connection (LT-095); or a provider on the internet, or a name that only looks local, is
  // called "on this computer".
  it.each([
    ['http://127.0.0.1:11434/v1', true], ['http://localhost:1234/v1/chat/completions', true], ['http://[::1]:8080', true], ['https://localhost:8443/v1', true],
    ['https://api.openai.com/v1', false], ['https://localhost.evil.example/v1', false], ['http://192.168.1.5:11434/v1', false], ['not an address', false], [undefined, false],
  ])('says where the provider that did not answer runs: %s', (address, here) => {
    const sentence = here ? 'Could not reach the AI provider on this computer. Check that it is running, then try again.'
      : 'Could not reach the AI provider (network issue). Check your connection and try again.';
    const error = new Error('net::ERR_CONNECTION_REFUSED');
    expect(aiProviderFailureSentence(error, address)).toBe(sentence);
    noteAIProviderError(error, address);
    expect(inboxAgentFailureMessage(error)).toBe(sentence);
    // It answers, but with a refusal: running is not the problem.
    const refused = Object.assign(new Error('no'), { status: 401 });
    noteAIProviderError(refused, address);
    expect(inboxAgentFailureMessage(refused)).not.toMatch(/on this computer|connection/);
  });

  // Breaks: a fault of our own inside a provider call is blamed on the provider, or shown as it is.
  it('stays with the fixed sentence when the provider call failed for an unknown reason', () => {
    const bug = new Error(SENTINEL);
    for (const value of [bug, 'text', null]) noteAIProviderError(value);
    expect(inboxAgentFailureMessage(bug)).toBe(INBOX_AGENT_FAILURE_MESSAGE);
    expect(inboxAgentFailureMessage(null)).toBe(INBOX_AGENT_FAILURE_MESSAGE);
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
