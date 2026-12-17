import { describe, expect, it } from 'vitest';

import { isMailgunOpenPixel, isTrackerImageSrc } from '../../../src/utils/tracker-image';

// What breaks if this file fails: the one tracker-pixel test main's LLM
// cleaner and the renderer's thread summary share drops a content image, keeps
// a tracking pixel — or is quadratic again on a src a sender wrote (the regex
// it replaced rescanned the src from every `mailgun`).

/** The regex both callers used before, verbatim: the reference. */
const BEFORE = /track\.|\/o\/\?|\/open\?|\/pixel|\/tracking|\/beacon|\/__track|sendclean|hs-analytics|mailchimp\.com\/track|sendgrid\.net\/wf|mailgun.*\/o\/|salesforce\.com\/servlet\/servlet\.ImageServer/i;

/** Every string of up to `maxTokens` tokens from `tokens`. */
function allStrings(tokens: readonly string[], maxTokens: number): string[] {
  let level = [''];
  const out = [''];
  for (let i = 0; i < maxTokens; i += 1) {
    level = level.flatMap((prefix) => tokens.map((token) => prefix + token));
    for (const s of level) out.push(s);
  }
  return out;
}

describe('isTrackerImageSrc', () => {
  // Breaks if the shared test answers differently from the regex it replaced.
  it('answers exactly what the regex it replaced answered', () => {
    const tokens = ['mailgun', 'MailGun', '/o/', '/O/', '/o/?', '\n', '\r', ' ', ' ', 'x', 'track.', 'mailgu', 'n/o/'];
    const inputs = [
      ...allStrings(tokens, 4),
      'https://t.example/open?id=1', 'https://cdn.example/pixel.gif', 'https://x.example/tracking/1', 'https://x.example/beacon',
      'https://x.example/__track', 'https://sendclean.example/a', 'https://hs-analytics.net/x', 'https://us1.mailchimp.com/track/open',
      'https://u1.sendgrid.net/wf/open', 'https://na1.salesforce.com/servlet/servlet.ImageServer?id=1', 'https://cdn.example/logo.png',
      'https://email.mailgun.example.org/o/eJw', 'https://mailgun.example/x\n/o/', 'HTTPS://TRACK.EXAMPLE/X',
    ];
    expect(inputs.filter((src) => isTrackerImageSrc(src) !== BEFORE.test(src))).toEqual([]);
    expect(isTrackerImageSrc('https://email.mailgun.example.org/o/eJw')).toBe(true);
    expect(isTrackerImageSrc('https://cdn.example/logo.png')).toBe(false);
  });

  // Breaks: a src of `mailgun` repeated makes the test rescan the rest of the
  // src from each one again. Under the regex this replaced this case took
  // about 23 s on an M-series Mac (2026-12-05), past the test timeout.
  it('is linear on a src of `mailgun` repeated', () => {
    expect(isTrackerImageSrc('mailgun'.repeat(100_000))).toBe(false);
    expect(isMailgunOpenPixel(`${'mailgun'.repeat(100_000)}/O/`)).toBe(true);
  });
});
