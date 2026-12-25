/** What the user reads after "Review signatures now" (audit AI-34, CAL-D23). */
import { describe, expect, it } from 'vitest';

import type { EnrichContactSkipped } from '../../../../src/services/contact-enrichment-service';
import { mayHoldNumbers, signatureReviewNote } from '../../../../src/utils/signature-review';

const done = (changed: boolean) => signatureReviewNote({ ok: true, enrichment: {}, mobileE164: null, enrichedThroughEmailAt: 1, scannedEmailCount: 1, changed });
const ended = (reason: EnrichContactSkipped['reason'], more: Partial<EnrichContactSkipped> = {}) => signatureReviewNote({ ok: false, reason, ...more });

describe('how a review of signatures ended', () => {
  // Breaks: "nothing new" is shown in red, as if something were broken.
  it('is no failure when there was nothing to find or to read', () => {
    expect(ended('no_signals')).toEqual({ text: 'Nothing new found in the latest emails.', failed: false });
    expect(done(false)).toEqual({ text: 'Up to date. Nothing new found in the latest emails.', failed: false });
    expect(done(true)).toEqual({ text: 'Details updated from the latest emails.', failed: false });
    for (const reason of ['unchanged_signature', 'cadence_not_due', 'own_address', 'automated_sender', 'no_inbound_mail', 'awaiting_body', 'unverified_mail', 'ai_disabled', 'onboarding'] as const) {
      expect(ended(reason).failed).toBe(false);
    }
  });

  // Breaks: mail that failed the sender check is said not to be downloaded.
  it('names the reason there was nothing to read', () => {
    expect(ended('unverified_mail').text).toContain('failed the sender check');
    expect(ended('awaiting_body').text).toContain('still being downloaded');
    expect(ended('no_inbound_mail').text).not.toContain('download');
    expect(ended('own_address').text).toContain('your own address');
  });

  // Breaks: "Configure an AI provider first" reads like a refusal while details were just saved.
  it('says what was saved without an AI provider', () => {
    expect(ended('no_provider', { changed: true })).toMatchObject({ text: expect.stringContaining('Details from the latest emails were saved.'), failed: false });
    expect(ended('no_provider', { changed: false })).toMatchObject({ text: expect.stringContaining('Nothing new found'), failed: false });
  });

  // Breaks (LT-052): "Nothing new found" stands above the number that was just added; or a failed
  // review hides that there is one.
  it('names a phone number that was found', () => {
    const FOUND = 'A phone number was found in the latest emails.';
    const review = { enrichment: {}, mobileE164: null, enrichedThroughEmailAt: 1, scannedEmailCount: 1 };
    expect(signatureReviewNote({ ok: true, ...review, changed: false }, true)).toEqual({ text: FOUND, failed: false });
    expect(signatureReviewNote({ ok: true, ...review, changed: true }, true)).toEqual({ text: 'Details updated from the latest emails.', failed: false });
    expect(signatureReviewNote({ ok: false, reason: 'no_signals' }, true)).toEqual({ text: FOUND, failed: false });
    expect(signatureReviewNote({ ok: false, reason: 'no_provider' }, true).text).toMatch(/^Details from the latest emails were saved\./);
    expect(signatureReviewNote({ ok: false, reason: 'llm_failed' }, true)).toEqual({ text: `${FOUND} The AI provider gave no usable answer. Try again.`, failed: true });
    expect(signatureReviewNote({ ok: false, reason: 'no_provider', saveFailed: true }, true)).toEqual({ text: `${FOUND} The details could not be saved. Try again.`, failed: true });
  });

  // Breaks: a search for numbers runs over mail that is not there, or is left out after a review that worked.
  it('knows when there is mail to look for numbers in', () => {
    expect(mayHoldNumbers({ ok: true, enrichment: {}, mobileE164: null, enrichedThroughEmailAt: 1, scannedEmailCount: 1, changed: false })).toBe(true);
    for (const reason of ['no_signals', 'no_provider', 'llm_failed', 'automated_sender', 'unchanged_signature'] as const) expect(mayHoldNumbers({ ok: false, reason })).toBe(true);
    for (const reason of ['no_contact', 'own_address', 'no_inbound_mail', 'awaiting_body', 'unverified_mail', 'mail_unavailable'] as const) expect(mayHoldNumbers({ ok: false, reason })).toBe(false);
  });

  // Breaks: a real failure looks like "nothing new", and nobody tries again.
  it('is a failure when something went wrong, in words of ours', () => {
    expect(ended('mail_unavailable')).toEqual({ text: "This contact's emails could not be read. Try again.", failed: true });
    expect(ended('no_contact').failed).toBe(true);
    expect(ended('llm_failed', { detail: 'sentinel 401 body' })).toEqual({ text: 'The AI provider gave no usable answer. Try again.', failed: true });
    for (const reason of ['llm_failed', 'no_provider'] as const) expect(ended(reason, { saveFailed: true, detail: 'sentinel' })).toEqual({ text: 'The details could not be saved. Try again.', failed: true });
  });
});
