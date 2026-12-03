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
