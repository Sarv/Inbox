import { describe, expect, it, vi } from 'vitest';

import { BehaviorIntelligence, type BehaviorIntelligenceDeps } from '../../../src/agent/behavior-intelligence';

// Breaks: the scorer keeps the working hours (and the address) of the first account it
// scored, and ranks the mail of every other account by them.
describe('BehaviorIntelligence with several accounts', () => {
  it('asks for the working hours of each account once, and survives one it cannot read', () => {
    let account = 'asha@first.test';
    const getPeakHours = vi.fn(() => { if (account.startsWith('broken')) throw new Error('locked'); return [9]; });
    const scorer = new BehaviorIntelligence({
      get userEmail() { return account; }, userName: 'Asha',
      getSenderSignalData: () => ({}), getThreadParticipation: () => ({}), getContactType: () => 'unknown', getPeakHours,
    } as unknown as BehaviorIntelligenceDeps);
    const hours = () => (scorer as unknown as { getPeakHours(): number[] }).getPeakHours();
    expect([hours(), hours()]).toEqual([[9], [9]]);
    expect(getPeakHours).toHaveBeenCalledTimes(1);
    account = 'ben@second.test';
    hours();
    expect(getPeakHours).toHaveBeenCalledTimes(2);
    account = 'broken@third.test';
    expect(hours()).toEqual([9, 10, 11, 14, 15]);
  });

  // Breaks: on a Gmail account the mail of every stranger at gmail.com is ranked as a colleague's.
  it.each([['me@gmail.com', 'stranger@gmail.com', false], ['me@acme.test', 'ann@acme.test', true]])('for %s, %s is a colleague: %s', (userEmail, fromAddress, colleague) => {
    const scorer = new BehaviorIntelligence({
      userEmail, userName: '', getSenderSignalData: () => { throw new Error('no history'); }, getThreadParticipation: () => null, getContactType: () => 'unknown', getPeakHours: () => [],
    } as unknown as BehaviorIntelligenceDeps);
    const score = scorer.scoreEmail({ id: 'e', fromAddress, toAddress: userEmail, date: Math.floor(Date.now() / 1000), subject: 'Hello', tags: '' } as never);
    expect(score.signals.senderRelationship.relationship.includes('colleague')).toBe(colleague);
  });
});
