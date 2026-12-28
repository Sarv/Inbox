import { describe, expect, it } from 'vitest';

import { findMeetingLink, MAX_MEETING_LINK_LENGTH, MEETING_SERVICES } from '../../../src/utils/meeting-link';

/**
 * The link behind an event's Join button (audit calendar-10). What breaks if this file fails:
 *  - a meeting has no Join button, and the user copies a long link out of the notes at the moment it starts;
 *  - a stranger's link gets a Join button although it is not a meeting service's.
 */

const joins: Array<[string, string]> = [
  ['Google Meet', 'https://meet.google.com/abc-defg-hij'],
  ['Google Meet', 'https://meet.google.com/lookup/team-sync'],
  ['Zoom', 'https://zoom.us/j/1234567890?pwd=aGVsbG8.1'],
  ['Zoom', 'https://us02web.zoom.us/w/123'],
  ['Zoom', 'https://acme.zoom.us/my/olga'],
  ['Zoom', 'https://agency.zoomgov.com/j/123'],
  ['Microsoft Teams', 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_x%40thread.v2/0?context=%7b%22Tid%22%3a%22t%22%7d'],
  ['Microsoft Teams', 'https://teams.microsoft.com/meet/2233?p=abc'],
  ['Microsoft Teams', 'https://teams.live.com/meet/9311'],
  ['Microsoft Teams', 'https://gov.teams.microsoft.us/l/meetup-join/19'],
  ['Webex', 'https://acme.webex.com/meet/olga'],
  ['Webex', 'https://acme.webex.com/acme/j.php?MTID=m1'],
  ['Webex', 'https://acme.webex.com/wbxmjs/joinservice/sites/acme/meeting/download/1'],
  ['Zoho Meeting', 'https://meeting.zoho.in/join?key=123'],
  ['Zoho Meeting', 'https://meeting.zoho.com/meeting/public/videoprv?key=1'],
  ['Zoho Meeting', 'https://meet.zoho.com/abc-def'],
  ['Zoho Meeting', 'https://meet.zoho.in/abc-def'],
  ['GoTo Meeting', 'https://meet.goto.com/123456789'],
  ['GoTo Meeting', 'https://global.gotomeeting.com/join/123'],
  ['Jitsi Meet', 'https://meet.jit.si/OurRoom'],
];

describe('findMeetingLink', () => {
  it.each(joins)('finds a %s link: %s', (service, url) => {
    expect(findMeetingLink(url)).toEqual({ url, service });
    expect(findMeetingLink(`Join here (${url}), at ten.`)?.url).toBe(url);
    expect(findMeetingLink(`Join <${url}> or <a href="${url}">click</a>`)?.url).toBe(url);
  });
  it('has a tested link for every service it knows', () => {
    expect(new Set(joins.map(([, url]) => MEETING_SERVICES.find(known => known.joins(new URL(url)) && new URL(url).hostname.endsWith(known.domain))?.domain))).toEqual(new Set(MEETING_SERVICES.map(known => known.domain)));
  });

  // Breaks: "Join" leads to a site that only looks like the service, or signs in somewhere with the link's own password.
  it.each([
    'https://meet.google.com.evil.example/abc-defg-hij', 'https://evil.example/meet.google.com/abc-defg-hij', 'https://evil.example/?u=https://meet.google.com/abc-defg-hij',
    'https://notzoom.us/j/123', 'https://zoom.us.evil.example/j/123', 'https://zoom.us@evil.example/j/123', 'https://user:pass@zoom.us/j/123', 'https://zoom.us:8443/j/123',
    'http://zoom.us/j/123', 'https://sub.meet.jit.si/Room', 'https://mеet.google.com/abc-defg-hij', 'javascript:https//zoom.us/j/1', 'https://[/j/1',
  ])('does not take %s', url => expect(findMeetingLink(url)).toBeNull());

  // Breaks: the button opens a help, download or sign-in page instead of the meeting.
  it.each(['https://zoom.us', 'https://zoom.us/j/', 'https://zoom.us/download', 'https://support.zoom.us/hc/en-us/articles/1', 'https://meet.google.com/', 'https://meet.google.com/tel/abc', 'https://teams.microsoft.com/l/channel/1', 'https://acme.webex.com/acme/j.php', 'https://www.webex.com/pricing.html', 'https://meeting.zoho.com/join', 'https://meet.jit.si/'])(
    'does not take a page that joins no meeting: %s', url => expect(findMeetingLink(url)).toBeNull());

  // Breaks: with an organizer's Zoom link in the place, Join opens the Google Meet that Google added by itself.
  it('takes the first text that has one, and the first in it', () => {
    const zoom = 'https://zoom.us/j/1'; const meet = 'https://meet.google.com/abc-defg-hij';
    expect(findMeetingLink(null, '', undefined, 'Room 4', `Agenda: https://docs.example.com/x then ${zoom}\nor ${meet}`, meet)?.url).toBe(zoom);
    expect(findMeetingLink(`HTTPS://ZOOM.US/j/9`)?.url).toBe('https://zoom.us/j/9');
    expect(findMeetingLink('İİİ https://zoom.us/j/7?a=1&amp;b=2')?.url).toBe('https://zoom.us/j/7?a=1&b=2');
    expect(findMeetingLink()).toBeNull();
  });

  // Breaks: in a company with Safe Links no meeting has a Join button; or the wrapped link is opened without the wrapper the mail system put there.
  it('knows a meeting behind a mail system\'s wrapper, and keeps the link as written', () => {
    const safe = `https://eur01.safelinks.protection.outlook.com/?url=${encodeURIComponent('https://teams.microsoft.com/l/meetup-join/19')}&data=05`;
    expect(findMeetingLink(safe)).toEqual({ url: safe, service: 'Microsoft Teams' });
    expect(findMeetingLink('https://www.google.com/url?q=https://meet.google.com/abc-defg-hij&sa=D')?.service).toBe('Google Meet');
    expect(findMeetingLink('https://www.google.com/url?q=http://zoom.us/j/1')).toBeNull();
    expect(findMeetingLink('https://bit.ly/zoom')).toBeNull();
  });

  // Breaks: something that is too long to be a link, put before the real one, takes the Join button away.
  it('goes on after a link that is too long to be one', () => {
    const long = `https://zoom.us/j/${'9'.repeat(MAX_MEETING_LINK_LENGTH)}`;
    expect(findMeetingLink(long)).toBeNull();
    expect(findMeetingLink(`${'https://'.repeat(50_000)} https://zoom.us/j/1`)?.url).toBe('https://zoom.us/j/1');
    expect(findMeetingLink(`${'https://x '.repeat(50_000)}${long} https://zoom.us/j/2`)?.url).toBe('https://zoom.us/j/2');
  });
});
