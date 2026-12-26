import { describe, expect, it } from 'vitest';

import { greetingOf, signOffOf } from '../../../src/agent/reply-style-lines';

describe('the sign-off an AI reply copies', () => {
  // Breaks: replies lose the user's own way of signing off.
  it.each([
    'Thanks,', 'thanks', 'Thanks!', 'Thank you.', 'Thanks, Ravi', 'Best, R.K. Sharma', 'Best regards,', 'Kind regards', 'Warmest wishes,',
    'Thanks and regards,', 'Thanks & Regards', 'Many thanks,', 'Thanks so much, Ravi', 'Cheers', 'Sincerely,', 'Yours faithfully,', 'Thanks, रवि',
  ])('keeps %j', line => {
    expect(signOffOf(`  ${line} `)).toBe(line);
  });

  // Breaks: every reply to this person ends "thanks, I will check and come", a sentence
  // about another mail that was cut in the middle.
  it.each([
    'Thanks, I will check and come back', 'thanks, I will check and come ', 'Thanks, I will check', 'Thanks for the contract.', 'Best price is 500',
    'Thanksgiving is on Thursday', 'Regardsless', 'I will check. Thanks', '', `Thanks,${' '.repeat(100_000)}`, `Thanks ${'A '.repeat(60)}`,
  ])('refuses %#', line => {
    expect(signOffOf(line)).toBeNull();
  });
});

describe('the greeting an AI reply copies', () => {
  // Breaks: replies open differently from how the user writes to this person.
  it.each([['Dear Bob,', 'Dear Bob,'], ['Hi Bob & Ann,', 'Hi Bob & Ann,'], ['Hello there', 'Hello there'], ['Good morning Mr. Rao!', 'Good morning Mr. Rao!'], ['hi', 'hi'],
    // The greeting alone, without the message that follows it on the same line.
    ['Hi Bob, thanks for sending the contract so quickly', 'Hi Bob,']])('reads %j', (line, greeting) => {
    expect(greetingOf(line)).toBe(greeting);
  });

  // Breaks: a reply opens with half a sentence of an older mail.
  it.each(['Hi Bob can you call me back today', 'Hello I wanted to ask you about the price of the contract', 'Highlights of the week', 'Please find it attached', '', `Hi${' x'.repeat(50_000)}`])('refuses %#', line => {
    expect(greetingOf(line)).toBeNull();
  });
});
