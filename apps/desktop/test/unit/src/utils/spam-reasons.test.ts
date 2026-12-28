import { describe, expect, it } from 'vitest';

import { assessEmailSecurity } from '../../../../src/utils/email-security';
import { storedSpamReasons } from '../../../../src/utils/spam-reasons';

const STORED = JSON.stringify([
  { id: 'known-spammer', points: 5, detail: 'You reported this sender as spam' },
  { id: 'auth-failed', points: 3, detail: 'SPF failed' },
]);

// Breaks (LT-133): mail of a sender the user only BLOCKED says that they reported them, on the
// Security page or in the warning over the open message.
describe('storedSpamReasons', () => {
  it('says blocked or reported, and leaves every other reason as it is stored', () => {
    expect(storedSpamReasons(STORED)).toEqual([
      { id: 'known-spammer', points: 5, detail: 'You blocked or reported this sender' },
      { id: 'auth-failed', points: 3, detail: 'SPF failed' },
    ]);
    expect(storedSpamReasons(null)).toEqual([]);
    expect(storedSpamReasons('not json')).toEqual([]);
  });

  it('is what the shield and the warning say too', () => {
    const { checks } = assessEmailSecurity({ fromName: 'X', fromAddress: 'x@y.example', html: null, authStatus: null, spamScore: 8, spamReasons: STORED });
    const said = JSON.stringify(checks);
    expect(said).toContain('You blocked or reported this sender');
    expect(said).not.toContain('You reported this sender as spam');
  });
});
