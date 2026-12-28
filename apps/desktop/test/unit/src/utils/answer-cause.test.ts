import { describe, expect, it } from 'vitest';

import { answerCause } from '../../../../src/utils/answer-cause';

describe('why something main was asked for failed', () => {
  // THE fault (LT-115). Breaks: app.log says "reconnect failed: Error" and "no
  // connection yet: Error", which tells nobody what to look for.
  it('is the code of the answer', () => {
    expect(answerCause(Object.assign(new Error('x'), { code: 'NETWORK_UNREACHABLE' }))).toBe('NETWORK_UNREACHABLE');
    expect(answerCause({ success: false, error: 'x', code: 'AUTH_REFUSED' })).toBe('AUTH_REFUSED');
  });
  it('says so when there is none', () => {
    expect(answerCause(new Error('x'))).toBe('no code given');
    expect(answerCause({ success: false, error: 'x' })).toBe('no code given');
  });
  // Breaks: a fault in our own code reads as an answer of the server's.
  it('keeps the class of any other error', () => {
    expect(answerCause(new TypeError('x'))).toBe('TypeError');
  });
});
