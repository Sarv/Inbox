import { describe, expect, it } from 'vitest';

import {
  APP_LINK_PAGES,
  GOOGLE_PERMISSIONS_URL,
  INBOX_PRIVACY_POLICY_URL,
  isAppLink,
  MICROSOFT_PERSONAL_CONSENT_URL,
  MICROSOFT_WORK_APPS_URL,
  SARV_HOME_URL,
  TAVILY_HOME_URL,
  TRANSLATE_MAX_CHARS,
  translationUrl,
} from '../../../src/utils/app-links';

/**
 * The allowlist main's external-link gate opens without a warning (CASA 5.1.2).
 * What breaks if this file fails: a link in a message opens a look-alike or
 * third-party page without the warning (the allowlist matched too much), or
 * the app's own buttons start showing the warning (it matched too little).
 */
describe('app links', () => {
  // Breaks: the allowlist grows a page nobody added on purpose. Every entry
  // here is an address the app's own UI already opened before the gate, and
  // each is one page, Sarv's own included.
  it('is exactly the pages the UI links to', () => {
    expect(APP_LINK_PAGES).toEqual([
      'https://sarv.com/',
      'https://inbox.sarv.com/privacy-policy.html',
      'https://myaccount.google.com/permissions',
      'https://account.live.com/consent/Manage',
      'https://myapps.microsoft.com/',
      'https://tavily.com/',
    ]);
  });

  // Breaks: one of the app's own buttons shows the warning.
  it.each([SARV_HOME_URL, INBOX_PRIVACY_POLICY_URL, GOOGLE_PERMISSIONS_URL, MICROSOFT_PERSONAL_CONSENT_URL, MICROSOFT_WORK_APPS_URL, TAVILY_HOME_URL])(
    'accepts the app link %s',
    (url) => {
      expect(isAppLink(url)).toBe(true);
    },
  );

  // Breaks: the exact-page match is thrown by case in the host or a default
  // port, so the app's own Sarv link starts asking.
  it('accepts an app page in any host case and with the default port', () => {
    expect(isAppLink('HTTPS://SARV.COM/')).toBe(true);
    expect(isAppLink('https://sarv.com:443')).toBe(true);
    expect(isAppLink('https://Inbox.Sarv.com/privacy-policy.html')).toBe(true);
  });

  // Breaks: Sarv's sites are trusted as whole origins, so any page a message
  // names on them opens without a word. The app links to two pages there, and
  // only those two may skip the warning.
  it.each([
    'https://sarv.com/pricing',
    'https://sarv.com/?ref=mail',
    'https://sarv.com/#top',
    'https://inbox.sarv.com/',
    'https://inbox.sarv.com/anything.html',
    'https://inbox.sarv.com/privacy-policy.html?x=1',
  ])('refuses %s, another page on a Sarv site', (url) => {
    expect(isAppLink(url)).toBe(false);
  });

  // THE regression: a match that is a prefix or a suffix match, or ignores the
  // scheme or the port, lets a look-alike open silently.
  it.each([
    'https://sarv.com.evil.example/',
    'https://evil.example/https://sarv.com',
    'https://evilsarv.com/',
    'https://www.sarv.com/',
    'https://sarv.com.:443/',
    'http://sarv.com/',
    'https://sarv.com:8443/',
    'http://inbox.sarv.com/privacy-policy.html',
    'https://sarv.com@evil.example/',
  ])('refuses %s, which is another origin', (url) => {
    expect(isAppLink(url)).toBe(false);
  });

  // Breaks: a third-party site becomes trusted as a whole, so any of its pages
  // (a redirector, a proxy) opens from a message without a word.
  it.each([
    'https://myaccount.google.com/',
    'https://myaccount.google.com/permissions?continue=https://evil.example',
    'https://myaccount.google.com/permissions#x',
    'https://account.live.com/consent/Manage/../../redirect',
    'https://tavily.com/anything',
    'https://user@tavily.com/',
    'http://tavily.com/',
  ])('refuses %s, which is not exactly an app page', (url) => {
    expect(isAppLink(url)).toBe(false);
  });

  // Breaks: something that is not an http(s) URL counts as an app link.
  it.each([undefined, null, 42, '', 'sarv.com', 'mailto:support@sarv.com', 'file:///sarv.com', 'javascript:alert(1)//https://sarv.com'])(
    'refuses %s, which is not an http(s) URL',
    (url) => {
      expect(isAppLink(url)).toBe(false);
    },
  );
});

describe('translationUrl (the Translate menu item, built by main)', () => {
  // Breaks: the address main builds differs from what the renderer used to
  // open (other parameters, other encoding), so Translate shows the wrong page.
  it('builds Google Translate\'s text page with sl=auto, the target and the text', () => {
    expect(translationUrl('Hello wörld & more?', 'en')?.href).toBe(
      'https://translate.google.com/?sl=auto&tl=en&text=Hello%20w%C3%B6rld%20%26%20more%3F',
    );
    expect(translationUrl('', 'zh-CN')?.href).toBe('https://translate.google.com/?sl=auto&tl=zh-CN&text=');
  });

  // THE boundary: the renderer chooses what is translated, never where the
  // browser goes. A URL (or parameters) in the text stays text.
  it('keeps a URL or extra parameters in the text as text to translate', () => {
    const url = translationUrl('https://evil.example/&u=https://evil.example', 'en')!;
    expect(url.origin).toBe('https://translate.google.com');
    expect(url.pathname).toBe('/');
    expect([...url.searchParams.keys()]).toEqual(['sl', 'tl', 'text']);
    expect(url.searchParams.get('text')).toBe('https://evil.example/&u=https://evil.example');
    expect(url.searchParams.has('u')).toBe(false);
  });

  // Breaks: an oversized text (longer than the menu item ever sends) or a
  // non-string is accepted, or the limit is off by one.
  it('takes text up to TRANSLATE_MAX_CHARS and refuses longer or non-string text', () => {
    expect(TRANSLATE_MAX_CHARS).toBe(5000);
    expect(translationUrl('x'.repeat(TRANSLATE_MAX_CHARS), 'en')).not.toBeNull();
    expect(translationUrl('x'.repeat(TRANSLATE_MAX_CHARS + 1), 'en')).toBeNull();
    for (const text of [undefined, null, 42, { text: 'x' }, ['x']]) expect(translationUrl(text, 'en')).toBeNull();
  });

  // Breaks: the target language smuggles more parameters (`en&u=…`) or an
  // address into the URL main builds.
  it.each([undefined, '', 'EN', 'english', 'en&u=https://evil.example', 'en-', 'en-US-x', 'https://evil.example', 7])(
    'refuses the target language %s',
    (target) => {
      expect(translationUrl('hello', target)).toBeNull();
    },
  );

  // Breaks: the Translate page joins the no-warning list, so a translate.google.com
  // link in a message (a proxy to any site) opens without a word.
  it('is not an app link: only main\'s own call opens it without the warning', () => {
    expect(isAppLink(translationUrl('hello', 'en')!.href)).toBe(false);
  });
});
