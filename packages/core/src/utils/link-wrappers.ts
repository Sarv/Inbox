/**
 * Link-wrapping, redirect and proxy sites: sites whose links forward to ANY
 * other site. Main's external-link gate treats them differently (CASA 5.1.2):
 *
 *  - "Don't ask again" is never offered for them, and a remembered entry is
 *    never honoured. Trusting the first hop would trust every destination
 *    behind it: in a Microsoft 365 tenant with Safe Links, EVERY link in every
 *    message is `*.safelinks.protection.outlook.com`, so one tick would turn
 *    the warning off for all mail.
 *  - When the wrapper carries the destination in plain sight (a query
 *    parameter holding a URL), the warning also names the destination's host,
 *    so the user is not judging only the wrapper. The destination is shown,
 *    never opened directly: what opens is the link the user clicked.
 *
 * Deliberately short. Each entry is a well-known forwarder that real mail is
 * full of; the list does not try to name every shortener on the internet (an
 * unknown one still gets the warning, it can only be remembered). The
 * shorteners named are the widely used ones whose links can be aimed at any
 * site by whoever makes them: the public services anybody can use, the ones
 * every user of a network or a posting tool gets, and Microsoft's aka.ms. A
 * shortener that only ever leads to its owner's own site (youtu.be, amzn.to) is
 * not a forwarder and is not listed. A domain matches itself and its
 * subdomains (`hostIsOrUnder`), never a look-alike.
 *
 * Pure (host-match only), so it can move to the renderer if a view ever needs it.
 */
import { hostIsOrUnder } from './host-match';

export interface LinkWrapperRule {
  /** The domain the forwarder lives on; its subdomains count too. */
  readonly domain: string;
  /** Only this exact path forwards (google.com/url); absent: every path. */
  readonly path?: string;
  /** Query parameters that carry the destination as a plain URL, tried in order. */
  readonly params?: readonly string[];
}

export const LINK_WRAPPERS: readonly LinkWrapperRule[] = Object.freeze([
  // Microsoft Defender for Office 365 Safe Links: every link in a protected
  // tenant's mail, e.g. nam02.safelinks.protection.outlook.com/?url=…
  { domain: 'safelinks.protection.outlook.com', params: ['url'] },
  // Google's redirector (search results, Gmail's link hand-off): google.com/url?q=…
  { domain: 'google.com', path: '/url', params: ['q', 'url'] },
  // Google Translate renders any site through Google (a known phishing proxy),
  // translate.google.com/translate?u=…, and the proxied sites themselves are
  // served as <site-with-dashes>.translate.goog.
  { domain: 'translate.google.com', params: ['u'] },
  { domain: 'translate.goog' },
  // Proofpoint URL Defense (v3 and v2). The destination is encoded in their own
  // scheme, so it is not unwrapped here.
  { domain: 'urldefense.com' },
  { domain: 'urldefense.proofpoint.com' },
  // Shorteners: the destination is only known to their server.
  // The networks' own: every link posted on X, and on LinkedIn.
  { domain: 't.co' },
  { domain: 'lnkd.in' },
  // Public shorteners anybody can make a link with, to anywhere.
  { domain: 'bit.ly' },
  { domain: 'bitly.com' },
  { domain: 'tinyurl.com' },
  { domain: 'is.gd' },
  { domain: 'v.gd' },
  { domain: 'cutt.ly' },
  { domain: 't.ly' },
  { domain: 'shorturl.at' },
  { domain: 'rb.gy' },
  { domain: 'rebrand.ly' },
  { domain: 'tiny.cc' },
  { domain: 's.id' },
  // The social-media schedulers' (Hootsuite, Buffer): any of their users' links.
  { domain: 'ow.ly' },
  { domain: 'buff.ly' },
  // Google's retired shortener: links made before 2019 still forward anywhere.
  { domain: 'goo.gl' },
  // Microsoft's redirector: any Microsoft employee can point one anywhere.
  { domain: 'aka.ms' },
  // Click trackers of the large bulk-mail senders (Mailchimp, SendGrid, Mandrill).
  { domain: 'list-manage.com' },
  { domain: 'sendgrid.net' },
  { domain: 'mandrillapp.com' },
]);

/** How many wrappers deep the destination is followed (Safe Links around a Google redirect…). */
export const MAX_UNWRAP_HOPS = 3;

function wrapperRuleFor(url: URL): LinkWrapperRule | undefined {
  return LINK_WRAPPERS.find(
    (rule) => hostIsOrUnder(url.hostname, rule.domain) && (rule.path === undefined || url.pathname === rule.path),
  );
}

/** Whether a link goes through a known forwarder (see LINK_WRAPPERS). */
export function isLinkWrapper(url: URL): boolean {
  return wrapperRuleFor(url) !== undefined;
}

/** The first of `names` whose value parses as an http(s) URL. */
function httpParam(url: URL, names: readonly string[]): URL | null {
  for (const name of names) {
    const value = url.searchParams.get(name);
    if (!value) continue;
    try {
      const parsed = new URL(value);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed;
    } catch {
      // Not a URL (Proofpoint's encoding, an id): nothing to show.
    }
  }
  return null;
}

/**
 * Where a wrapped link says it goes: the URL in the wrapper's destination
 * parameter, followed through up to MAX_UNWRAP_HOPS nested wrappers. Null when
 * the link is not a wrapper, or the wrapper does not carry a readable http(s)
 * destination. For DISPLAY only — never open the result in place of the link.
 */
export function unwrappedDestination(url: URL): URL | null {
  let current = url;
  let destination: URL | null = null;
  for (let hop = 0; hop < MAX_UNWRAP_HOPS; hop++) {
    const params = wrapperRuleFor(current)?.params;
    const next = params ? httpParam(current, params) : null;
    if (!next) break;
    destination = next;
    current = next;
  }
  return destination;
}
