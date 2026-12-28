/**
 * Mail providers anybody can have an address at. Such an address says nothing
 * about who its owner works for, and two people there are not colleagues.
 *
 * The one list for every rule about a contact's company. It used to be two, and
 * the shorter one took yahoo.in and gmx.de for companies.
 *
 * A list of our own and not the `free-email-domains` package: that one is not
 * for the window (see apps/desktop/vite/forbid-node-only-renderer.ts), and most
 * of its 14,000 entries are hosts nobody writes from. A test checks this list
 * against it.
 */

/** Providers with a domain of the same name in many countries: yahoo.in, hotmail.co.uk, gmx.de. */
const IN_MANY_COUNTRIES = new RegExp(
  '^(?:yahoo|ymail|rocketmail|hotmail|live|outlook|msn|windowslive|gmx|aol|yandex|fastmail|protonmail|tutanota|zohomail)'
  + '\\.(?:com|net|[a-z]{2}|(?:com|co|ne)\\.[a-z]{2})$',
);

const PROVIDERS: ReadonlySet<string> = new Set([
  // Everywhere
  'gmail.com', 'googlemail.com', 'icloud.com', 'me.com', 'mac.com', 'privaterelay.appleid.com',
  'proton.me', 'pm.me', 'tuta.com', 'tuta.io', 'tutamail.com', 'zoho.com', 'zoho.in', 'mail.com', 'email.com',
  'usa.com', 'hey.com', 'duck.com', 'hushmail.com', 'inbox.com', 'lycos.com', 'mailfence.com', 'runbox.com', 'startmail.com',
  // India
  'rediffmail.com', 'rediff.com', 'indiatimes.com',
  // United Kingdom, Ireland, North America, Australia, New Zealand
  'btinternet.com', 'virginmedia.com', 'ntlworld.com', 'talktalk.net', 'eircom.net',
  'comcast.net', 'verizon.net', 'att.net', 'sbcglobal.net', 'bellsouth.net', 'cox.net', 'charter.net', 'earthlink.net',
  'shaw.ca', 'sympatico.ca', 'bigpond.com', 'optusnet.com.au', 'xtra.co.nz',
  // Europe
  'web.de', 't-online.de', 'freenet.de', 'arcor.de', 'posteo.de', 'mailbox.org', 'bluewin.ch',
  'orange.fr', 'wanadoo.fr', 'free.fr', 'laposte.net', 'sfr.fr', 'libero.it', 'virgilio.it', 'tiscali.it', 'alice.it', 'tin.it',
  'telenet.be', 'skynet.be', 'ziggo.nl', 'kpnmail.nl', 'sapo.pt', 'wp.pl', 'o2.pl', 'onet.pl', 'interia.pl',
  'seznam.cz', 'email.cz', 'centrum.cz', 'abv.bg', 'freemail.hu', 'inbox.lv',
  'mail.ru', 'bk.ru', 'list.ru', 'inbox.ru', 'rambler.ru', 'ya.ru', 'ukr.net',
  // East Asia and South America
  'qq.com', 'foxmail.com', '163.com', '126.com', 'yeah.net', 'sina.com', 'sohu.com',
  'naver.com', 'hanmail.net', 'daum.net', 'nate.com', 'docomo.ne.jp', 'uol.com.br', 'bol.com.br', 'terra.com.br', 'ig.com.br',
]);

/** Is `domain` (the part behind the @) such a provider's? */
export function isPublicMailDomain(domain: string): boolean {
  const host = domain.trim().toLowerCase();
  return PROVIDERS.has(host) || IN_MANY_COUNTRIES.test(host);
}
