import { afterEach, describe, expect, it, vi } from 'vitest';

import { allowCertificateReview, formatFingerprint } from '../../../../src/utils/certificate-review';

// What breaks if this file fails: a form the user submits to (re)connect no
// longer arms main's certificate question for that connect (so a self-signed
// server can never be approved), arms the wrong transport, or the arm throws
// and breaks the submit.

const setApi = (api: unknown) => { (globalThis as unknown as { window: unknown }).window = { electronAPI: api }; };
afterEach(() => { delete (globalThis as unknown as { window?: unknown }).window; });

describe('allowCertificateReview', () => {
  // Breaks: the arm never reaches main, or names the wrong account or transport.
  it('arms main\'s question for that account and transport', () => {
    const review = vi.fn(async () => ({ success: true, data: { armed: true } }));
    setApi({ certificates: { review } });
    allowCertificateReview('acct-a', 'imap');
    allowCertificateReview('acct-a', 'smtp');
    expect(review.mock.calls).toEqual([['acct-a', 'imap'], ['acct-a', 'smtp']]);
  });

  // Breaks: a missing account, an older main without the channel, or a failing
  // IPC turns into an exception in the submit handler.
  it('does nothing without an account, and never throws', async () => {
    const review = vi.fn(async () => { throw new Error('no handler'); });
    setApi({ certificates: { review } });
    allowCertificateReview(null, 'imap');
    allowCertificateReview(undefined, 'smtp');
    expect(review).not.toHaveBeenCalled();
    expect(() => allowCertificateReview('acct-a', 'imap')).not.toThrow();
    setApi({});
    expect(() => allowCertificateReview('acct-a', 'imap')).not.toThrow();
    setApi({ certificates: { review: () => { throw new Error('sync'); } } });
    expect(() => allowCertificateReview('acct-a', 'imap')).not.toThrow();
    await Promise.resolve();
  });
});

describe('formatFingerprint', () => {
  // Breaks: the fingerprint is shown as one unbroken 95-character run nobody can compare.
  it('groups a SHA-256 fingerprint in fours of eight pairs', () => {
    const fp = Array.from({ length: 32 }, (_, i) => (i + 16).toString(16).toUpperCase()).join(':');
    const groups = formatFingerprint(fp);
    expect(groups).toHaveLength(4);
    expect(groups.join(':')).toBe(fp);
    expect(groups[0].split(':')).toHaveLength(8);
  });
});
