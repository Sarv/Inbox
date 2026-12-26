/**
 * The link that joins an online meeting, found in what an organizer wrote: the
 * place, the notes, the event's URL, its conference property.
 *
 * Mail is written by strangers, so a link counts only when it is https on the
 * default port, carries no sign-in, points at a known meeting service by exact
 * host (`hostIsOrUnder`, never a substring) and at a page of it that joins a
 * meeting. Everything else in the text stays plain text.
 *
 * A link the recipient's mail system wrapped (Safe Links) or Google Calendar
 * sent through its redirector is recognised by the destination it carries, and
 * returned as it was written: what opens is the link in the mail, and main's
 * external-link gate (`openExternalUrl`) still warns and names both hosts.
 *
 * Pure (link-wrappers, host-match and trim-chars only), so the renderer can
 * import it (`@sarvinbox/core/meeting-link`). Linear in the length of the text.
 */
import { hostIsOrUnder } from './host-match';
import { unwrappedDestination } from './link-wrappers';
import { trimCharsEnd } from './trim-chars';

export interface MeetingLink {
  /** The link as it was written, to be opened through the external-link gate. */
  url: string;
  /** The service's name, for the button. */
  service: string;
}

interface MeetingService {
  readonly service: string;
  readonly domain: string;
  /** Only this host, not the ones under it. */
  readonly exact?: boolean;
  /** Whether a page of that host joins a meeting: its marketing, help and sign-in pages do not. */
  readonly joins: (url: URL) => boolean;
}

/** The path begins with one of these and goes on after it. */
const under = (...starts: string[]) => (url: URL): boolean => {
  const path = url.pathname.toLowerCase();
  return starts.some((start) => path.startsWith(start) && path.length > start.length);
};

/** meeting.zoho.com/join?key=…, …/meeting/public/…?key=… */
const zohoJoins = (url: URL): boolean => url.searchParams.has('key') && (url.pathname === '/join' || under('/meeting/')(url));

export const MEETING_SERVICES: readonly MeetingService[] = Object.freeze([
  // meet.google.com/abc-defg-hij, meet.google.com/lookup/…
  { service: 'Google Meet', domain: 'meet.google.com', exact: true, joins: (url: URL) => /^\/(?:[a-z]{3,4}-[a-z]{3,5}-[a-z]{3,4}|lookup\/[^/]+)\/?$/i.test(url.pathname) },
  { service: 'Zoom', domain: 'zoom.us', joins: under('/j/', '/w/', '/my/', '/wc/') },
  { service: 'Zoom', domain: 'zoomgov.com', joins: under('/j/', '/w/', '/my/', '/wc/') },
  { service: 'Microsoft Teams', domain: 'teams.microsoft.com', joins: under('/l/meetup-join/', '/meet/') },
  { service: 'Microsoft Teams', domain: 'teams.live.com', joins: under('/meet/') },
  { service: 'Microsoft Teams', domain: 'teams.microsoft.us', joins: under('/l/meetup-join/', '/meet/') },
  // company.webex.com/meet/name, …/company/j.php?MTID=…, …/wbxmjs/joinservice/…
  { service: 'Webex', domain: 'webex.com', joins: (url: URL) => under('/meet/', '/join/', '/wbxmjs/joinservice/')(url) || (url.pathname.toLowerCase().endsWith('/j.php') && url.searchParams.has('MTID')) },
  { service: 'Zoho Meeting', domain: 'meeting.zoho.com', exact: true, joins: zohoJoins },
  { service: 'Zoho Meeting', domain: 'meeting.zoho.in', exact: true, joins: zohoJoins },
  { service: 'Zoho Meeting', domain: 'meet.zoho.com', exact: true, joins: under('/') },
  { service: 'Zoho Meeting', domain: 'meet.zoho.in', exact: true, joins: under('/') },
  { service: 'GoTo Meeting', domain: 'meet.goto.com', exact: true, joins: under('/') },
  { service: 'GoTo Meeting', domain: 'gotomeeting.com', joins: under('/join/') },
  { service: 'Jitsi Meet', domain: 'meet.jit.si', exact: true, joins: under('/') },
]);

/** Longer than any join link, a Safe Link around a Teams one included. */
export const MAX_MEETING_LINK_LENGTH = 4096;
/** What ends a link in plain text, in an HTML attribute, or in `<…>`. */
const endsLink = (ch: string): boolean => ch <= ' ' || '<>"\'`{}|\\^\u00a0'.includes(ch);

const isPlainHttps = (url: URL): boolean => url.protocol === 'https:' && !url.port && !url.username && !url.password;

function serviceOf(url: URL): string | null {
  if (!isPlainHttps(url)) return null;
  return MEETING_SERVICES.find((known) => hostIsOrUnder(url.hostname, known.domain)
    && (!known.exact || url.hostname === known.domain) && known.joins(url))?.service ?? null;
}

function meetingLink(written: string): MeetingLink | null {
  if (written.length > MAX_MEETING_LINK_LENGTH) return null;
  let url: URL;
  try { url = new URL(written); } catch { return null; }
  if (!isPlainHttps(url)) return null;
  const direct = serviceOf(url);
  if (direct) return { url: url.href, service: direct };
  const destination = unwrappedDestination(url);
  const wrapped = destination && serviceOf(destination);
  return wrapped ? { url: url.href, service: wrapped } : null;
}

/** The first link that joins a meeting in `texts`, read in the order given; null when there is none. */
export function findMeetingLink(...texts: ReadonlyArray<string | null | undefined>): MeetingLink | null {
  for (const text of texts) {
    if (!text) continue;
    const scheme = /https:\/\//gi;
    for (let match = scheme.exec(text); match; match = scheme.exec(text)) {
      const from = match.index;
      let end = scheme.lastIndex;
      while (end < text.length && !endsLink(text[end]!)) end++;
      // Notes in HTML write the "&" of a link as "&amp;"; a sentence ends after one.
      const found = meetingLink(trimCharsEnd(text.slice(from, end), '.,;:!?)]*').split('&amp;').join('&'));
      if (found) return found;
      scheme.lastIndex = end;
    }
  }
  return null;
}
