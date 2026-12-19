/**
 * Whether an image is a known open-tracking pixel, by its src: the one test
 * the main process's LLM cleaner (`cleanEmailHtmlForLLM`) and the renderer's
 * thread-summary text (`compressHtmlToPlainTextForLLM`) drop images by.
 *
 * Pure, zero imports: the renderer deep-imports it (`@sarvinbox/core/tracker-image`).
 * Linear in the length of the src, which a sender writes: the one rule that
 * is not a plain string (Mailgun's) is a scan, never a `.*` regex.
 */

/** Tracker hosts and paths, each a plain string: one linear test. */
const TRACKER_SRC = /track\.|\/o\/\?|\/open\?|\/pixel|\/tracking|\/beacon|\/__track|sendclean|hs-analytics|mailchimp\.com\/track|sendgrid\.net\/wf|salesforce\.com\/servlet\/servlet\.ImageServer/i;

/**
 * Whether `src` has `mailgun` and later, on the same line, `/o/` (Mailgun's
 * open-tracking path): what `/mailgun.*\/o\//i` answered, found with one
 * search per line instead of a `.*` that is rescanned from every `mailgun`
 * (a src of `mailgun` repeated held the call for seconds).
 */
export function isMailgunOpenPixel(src: string): boolean {
  for (const line of src.split(/[\n\r\u2028\u2029]/)) {
    const at = line.search(/mailgun/i);
    if (at === -1) continue;
    const openPath = /\/o\//gi;
    openPath.lastIndex = at + 'mailgun'.length;
    if (openPath.test(line)) return true;
  }
  return false;
}

/**
 * Whether an image's src is a known tracker: exactly what the regex both
 * callers used to share answered (`track.`, `/o/?`, `/open?`, `/pixel`,
 * `/tracking`, `/beacon`, `/__track`, `sendclean`, `hs-analytics`,
 * Mailchimp, SendGrid, Mailgun and Salesforce open paths, any case).
 */
export function isTrackerImageSrc(src: string): boolean {
  return TRACKER_SRC.test(src) || isMailgunOpenPixel(src);
}
