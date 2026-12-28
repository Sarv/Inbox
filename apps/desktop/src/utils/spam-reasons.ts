import { parseSpamReasons } from '@sarv-in/mailguard/verdict';

/**
 * Reasons whose stored words are wrong for this app. The filter's list of
 * unwanted senders holds the ones the user blocked as well as the ones they
 * reported, and the library words every one of them as a report.
 */
const OUR_WORDS: Readonly<Record<string, string>> = {
  'known-spammer': 'You blocked or reported this sender',
};

/** The spam filter's stored reasons (`emails.spam_reasons`), worded as this app shows them everywhere. */
export const storedSpamReasons = (stored: string | null | undefined): ReturnType<typeof parseSpamReasons> =>
  parseSpamReasons(stored ?? null).map((reason) => (OUR_WORDS[reason.id] ? { ...reason, detail: OUR_WORDS[reason.id]! } : reason));
