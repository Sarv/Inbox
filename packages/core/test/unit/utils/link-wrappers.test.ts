import { describe, expect, it } from 'vitest';

import { isLinkWrapper, LINK_WRAPPERS, MAX_UNWRAP_HOPS, unwrappedDestination } from '../../../src/utils/link-wrappers';

/**
 * The known link forwarders main's external-link gate never lets the user
 * "trust" (CASA 5.1.2). What breaks if this file fails:
 *  - one "Don't ask again" on a Safe Links / Google redirect / Translate /
 *    shortener / click-tracker link silences the warning for every site
 *    behind it (in a Safe Links tenant: for all mail);
 *  - a look-alike of a forwarder's domain is treated as the forwarder (or an
 *    ordinary google.com page as a redirector);
 *  - the warning names a destination that is not the one in the link, or one
 *    that is not an http(s) URL.
 */

const u = (url: string) => new URL(url);

describe('isLinkWrapper', () => {
  // Breaks: the list loses a forwarder real mail is full of.
  it('names the agreed forwarders', () => {
    expect(LINK_WRAPPERS.map((rule) => rule.domain)).toEqual([
      'safelinks.protection.outlook.com',
      'google.com',
      'translate.google.com',
      'translate.goog',
      'urldefense.com',
      'urldefense.proofpoint.com',
      't.co',
      'lnkd.in',
      'bit.ly',
      'bitly.com',
      'tinyurl.com',
      'is.gd',
      'v.gd',
      'cutt.ly',
      't.ly',
      'shorturl.at',
      'rb.gy',
      'rebrand.ly',
      'tiny.cc',
      's.id',
      'ow.ly',
      'buff.ly',
      'goo.gl',
      'aka.ms',
      'list-manage.com',
      'sendgrid.net',
      'mandrillapp.com',
    ]);
  });

  // Breaks: a forwarder link can be remembered, trusting everything behind it.
  it.each([
    'https://nam02.safelinks.protection.outlook.com/?url=https%3A%2F%2Fevil.example%2F&data=x',
    'https://eur03.safelinks.protection.outlook.com/ap/w-59584e83/?url=https%3A%2F%2Fevil.example',
    'https://www.google.com/url?q=https://evil.example/&sa=D',
    'https://google.com/url?url=https://evil.example/',
    'https://translate.google.com/translate?sl=auto&tl=en&u=https://evil.example/',
    'https://translate.google.com/?sl=auto&tl=en&text=hello',
    'https://evil-example.translate.goog/login?_x_tr_sl=auto',
    'https://urldefense.com/v3/__https://evil.example/__;!!abc$',
    'https://urldefense.proofpoint.com/v2/url?u=https-3A__evil.example_&d=x',
    'https://t.co/AbCdEf',
    'https://lnkd.in/eXyZ',
    'https://brand.us1.list-manage.com/track/click?u=1&id=2',
    'https://u123.ct.sendgrid.net/ls/click?upn=abc',
    'https://mandrillapp.com/track/click/1/evil.example?p=abc',
    'https://T.CO./x',
  ])('treats %s as a forwarder', (url) => {
    expect(isLinkWrapper(u(url))).toBe(true);
  });

  // Breaks: a look-alike host passes for a forwarder (harmless alone, but it
  // means the match is a substring one), or every Google page is a redirector.
  it.each([
    'https://t.co.evil.example/x',
    'https://notlnkd.in/x',
    'https://safelinks.protection.outlook.com.evil.example/?url=https://x.example',
    'https://www.google.com/search?q=https://evil.example',
    'https://www.google.com/url/extra?q=https://evil.example',
    'https://mail.google.com/mail/u/0/',
    'https://evil.example/url?q=https://other.example',
    'https://outlook.com/?url=https://evil.example',
  ])('does not treat %s as a forwarder', (url) => {
    expect(isLinkWrapper(u(url))).toBe(false);
  });
});

// CASA 5.1.2 (independent review, 2026-12): only t.co and lnkd.in were listed,
// so a bit.ly or tinyurl.com link offered "Don't ask again", and one tick
// trusted every site anybody ever shortened there. Breaks if a shortener family
// drops out of the list (the warning gets its checkbox back) or the match turns
// into a substring one.
describe('URL shorteners', () => {
  // The public services anybody can make a short link with, to anywhere.
  it.each([
    'https://bit.ly/3AbCdEf',
    'https://bitly.com/3AbCdEf',
    'https://tinyurl.com/yc8x4abc',
    'https://preview.tinyurl.com/yc8x4abc',
    'https://is.gd/AbCdEf',
    'https://v.gd/AbCdEf',
    'https://cutt.ly/AbCdEf',
    'https://t.ly/AbCd',
    'https://shorturl.at/AbCdE',
    'https://rb.gy/abc123',
    'https://rebrand.ly/abc123',
    'https://tiny.cc/abc123',
    'https://s.id/abc123',
    'https://BIT.LY./Upper',
  ])('treats the public shortener link %s as a forwarder', (url) => {
    expect(isLinkWrapper(u(url))).toBe(true);
    // Only their server knows where it goes: nothing to name.
    expect(unwrappedDestination(u(url))).toBeNull();
  });

  // The posting tools' shorteners: every link any of their users schedules.
  it.each(['https://ow.ly/AbCd50Xyz', 'https://buff.ly/3AbCdEf'])('treats the posting-tool shortener link %s as a forwarder', (url) => {
    expect(isLinkWrapper(u(url))).toBe(true);
  });

  // Google's retired goo.gl (old links still forward anywhere, and Maps shares
  // live under it) and Microsoft's aka.ms (any employee can aim one anywhere).
  it.each([
    'https://goo.gl/AbCdEf',
    'https://maps.app.goo.gl/AbCdEf',
    'https://aka.ms/AbCdEf',
  ])('treats the vendor redirector link %s as a forwarder', (url) => {
    expect(isLinkWrapper(u(url))).toBe(true);
  });

  // A look-alike of a shortener, or a host merely containing its name, is an
  // ordinary site: it keeps its checkbox, and the match is not a substring one.
  it.each([
    'https://bit.ly.evil.example/x',
    'https://notbit.ly/x',
    'https://bitly.com.evil.example/x',
    'https://tinyurl.com.evil.example/x',
    'https://mytinyurl.com/x',
    'https://kiss.id/x',
    'https://aka.ms.evil.example/x',
    'https://xaka.ms/x',
    'https://goo.gl.evil.example/x',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://amzn.to/3AbCdEf',
  ])('does not treat %s as a shortener', (url) => {
    expect(isLinkWrapper(u(url))).toBe(false);
  });
});

describe('unwrappedDestination', () => {
  // Breaks: the Safe Links warning names only Microsoft's host, never where
  // the link goes — every link in a protected tenant looks the same.
  it('reads the destination out of Safe Links, Google and Translate links', () => {
    expect(unwrappedDestination(u('https://nam02.safelinks.protection.outlook.com/?url=https%3A%2F%2Fevil.example%2Flogin&data=05'))?.href)
      .toBe('https://evil.example/login');
    expect(unwrappedDestination(u('https://www.google.com/url?q=https://evil.example/a&sa=D'))?.hostname).toBe('evil.example');
    expect(unwrappedDestination(u('https://www.google.com/url?sa=D&url=http://evil.example/'))?.hostname).toBe('evil.example');
    expect(unwrappedDestination(u('https://translate.google.com/translate?sl=auto&u=https://evil.example/'))?.hostname).toBe('evil.example');
  });

  // Breaks: a look-alike Unicode destination is named as the brand it imitates.
  it('gives the destination host in punycode', () => {
    const wrapped = `https://nam02.safelinks.protection.outlook.com/?url=${encodeURIComponent('https://pаypal.com/')}`;
    expect(unwrappedDestination(u(wrapped))?.hostname).toBe('xn--pypal-4ve.com');
  });

  // Breaks: nested wrappers (Safe Links around a Google redirect) name the
  // inner wrapper instead of the real destination — or the loop is unbounded.
  it('follows nested wrappers, at most MAX_UNWRAP_HOPS deep', () => {
    const google = `https://www.google.com/url?q=${encodeURIComponent('https://evil.example/x')}`;
    const safe = `https://nam02.safelinks.protection.outlook.com/?url=${encodeURIComponent(google)}`;
    expect(unwrappedDestination(u(safe))?.hostname).toBe('evil.example');

    let deep = 'https://final.example/';
    for (let i = 0; i < MAX_UNWRAP_HOPS + 2; i++) deep = `https://www.google.com/url?q=${encodeURIComponent(deep)}`;
    const shown = unwrappedDestination(u(deep));
    expect(shown?.hostname).toBe('www.google.com');
  });

  // Breaks: a destination that is not a web address (javascript:, a file, an
  // id, Proofpoint's encoding) is named, or the first param shadows a valid second.
  it('names nothing that is not an http(s) URL', () => {
    expect(unwrappedDestination(u('https://www.google.com/url?q=javascript:alert(1)'))).toBeNull();
    expect(unwrappedDestination(u('https://www.google.com/url?q=file:///etc/passwd'))).toBeNull();
    expect(unwrappedDestination(u('https://www.google.com/url?q=not%20a%20url'))).toBeNull();
    expect(unwrappedDestination(u('https://www.google.com/url?q=&url=https://evil.example/'))?.hostname).toBe('evil.example');
    expect(unwrappedDestination(u('https://urldefense.proofpoint.com/v2/url?u=https-3A__evil.example_'))).toBeNull();
    expect(unwrappedDestination(u('https://t.co/AbCdEf'))).toBeNull();
    expect(unwrappedDestination(u('https://nam02.safelinks.protection.outlook.com/?data=05'))).toBeNull();
  });

  // Breaks: an ordinary link with a url= parameter is "unwrapped".
  it('names nothing for a link that is not a forwarder', () => {
    expect(unwrappedDestination(u('https://shop.example/redirect?url=https://evil.example/'))).toBeNull();
  });
});
