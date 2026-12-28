/** What "Review signatures now" tells the user about how it ended. */
import type { EnrichContactResult, EnrichContactSkipped } from '../services/contact-enrichment-service';

/** A line under a contact. `failed`: something went wrong, as opposed to nothing to report. */
export interface ReviewNote { text: string; failed: boolean }

const NOTHING_NEW = 'Nothing new found in the latest emails.';
/** Ends that are no failure: there was nothing to do, or nothing to read. */
const NOTHING_TO_DO: Readonly<Partial<Record<EnrichContactSkipped['reason'], string>>> = {
  no_signals: NOTHING_NEW,
  unchanged_signature: 'Up to date.',
  cadence_not_due: 'Up to date.',
  own_address: 'This is your own address, so there are no signatures to review.',
  automated_sender: 'This automated address has no personal signature.',
  no_inbound_mail: 'There are no emails from this address to review yet.',
  awaiting_body: 'The emails from this address are still being downloaded. Try again in a moment.',
  unverified_mail: 'The emails from this address failed the sender check, so no details are taken from them.',
  ai_disabled: 'Automatic AI enrichment is paused. Enable AI Assist in AI → Email Agent.',
  onboarding: 'Finish account setup before automatic enrichment starts.',
};

/** Ends that left mail unread, or found none: there are no phone numbers to look for either. */
const NO_MAIL_READ: ReadonlySet<EnrichContactSkipped['reason']> = new Set([
  'no_contact', 'own_address', 'no_inbound_mail', 'awaiting_body', 'unverified_mail', 'mail_unavailable',
]);
export const mayHoldNumbers = (result: EnrichContactResult | EnrichContactSkipped): boolean =>
  result.ok || !NO_MAIL_READ.has(result.reason);

const NUMBER_FOUND = 'A phone number was found in the latest emails.';

/** `numberFound`: a phone number the contact did not have was added after the review. */
export function signatureReviewNote(result: EnrichContactResult | EnrichContactSkipped, numberFound = false): ReviewNote {
  const note = reviewEnd(numberFound && !result.ok && result.reason === 'no_provider' ? { ...result, changed: true } : result);
  if (!numberFound || (result.ok ? result.changed : result.reason === 'no_provider' && !result.saveFailed)) return note;
  return note.failed ? { ...note, text: `${NUMBER_FOUND} ${note.text}` } : { text: NUMBER_FOUND, failed: false };
}

function reviewEnd(result: EnrichContactResult | EnrichContactSkipped): ReviewNote {
  if (result.ok) return { text: result.changed ? 'Details updated from the latest emails.' : `Up to date. ${NOTHING_NEW}`, failed: false };
  if (result.saveFailed) return { text: 'The details could not be saved. Try again.', failed: true };
  if (result.reason === 'no_provider') {
    return { text: `${result.changed ? 'Details from the latest emails were saved.' : NOTHING_NEW} To let AI look for more, add a provider in AI → Providers.`, failed: false };
  }
  const calm = NOTHING_TO_DO[result.reason];
  if (calm) return { text: calm, failed: false };
  return {
    text: result.reason === 'mail_unavailable' ? "This contact's emails could not be read. Try again."
      : result.reason === 'no_contact' ? 'This contact could not be found.'
        : 'The AI provider gave no usable answer. Try again.',
    failed: true,
  };
}
