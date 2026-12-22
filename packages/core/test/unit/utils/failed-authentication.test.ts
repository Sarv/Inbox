import { describe, expect, it } from 'vitest';

import { failedAuthentication } from '../../../src/utils/failed-authentication';

const verdict = (over: Record<string, string>): string =>
  JSON.stringify({ spf: 'unknown', dkim: 'unknown', dmarc: 'unknown', overall: 'none', ...over });

describe('failedAuthentication', () => {
  // If this breaks, forged mail is treated as genuine and may name a contact.
  it('is true for a message whose stored verdict failed', () => {
    expect(failedAuthentication(verdict({ dmarc: 'fail' }))).toBe(true);
    expect(failedAuthentication(verdict({ spf: 'fail', dkim: 'fail' }))).toBe(true);
  });

  // If this breaks, ordinary mail (forwarded, or from a server that records
  // little) counts as forged, and its senders never get a name.
  it('is false when the sender passed, or when only one of SPF and DKIM failed', () => {
    expect(failedAuthentication(verdict({ dmarc: 'pass', spf: 'fail', dkim: 'fail' }))).toBe(false);
    expect(failedAuthentication(verdict({ spf: 'fail', dkim: 'pass' }))).toBe(false);
  });

  // "Nothing was recorded" is not "it failed": mail synced by older versions
  // has no verdict at all, and must keep naming its senders.
  it.each([null, undefined, '', 'not json', 'null', '7', verdict({})])('is false for no usable verdict (%j)', (stored) => {
    expect(failedAuthentication(stored)).toBe(false);
  });
});
