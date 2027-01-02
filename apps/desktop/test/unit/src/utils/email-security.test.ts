// @vitest-environment happy-dom
// linkMismatches() parses the body with DOMParser, so this file needs a DOM.
import { describe, expect, it, vi } from 'vitest';

import { boundedHtml } from '../../../../src/utils/bounded-html';
import {
  assessEmailSecurity,
  filterFindings,
  firstFlaggedEmailId,
  LEVEL_COPY,
  linkRuleKey,
  parseAuthStatus,
  worstLevel,
  type LinkRuleSets,
} from '../../../../src/utils/email-security';

vi.mock('../../../../src/utils/bounded-html', async (importActual) => {
  const actual = await importActual<typeof import('../../../../src/utils/bounded-html')>();
  return { ...actual, boundedHtml: vi.fn(actual.boundedHtml) };
});

/**
 * The security level shown beside every sender.
 *
 * What this protects: a shield colour is a promise. Green on a forged bank
 * statement, or red on the user's own accountant, is worse than no shield at
 * all — so each level boundary is pinned to the evidence that earns it, and
 * the tests below are the contract the tooltip, banner and Security page all
 * share through this one function.
 */
const auth = (spf: string, dkim: string, dmarc: string, overall: string) =>
  JSON.stringify({ spf, dkim, dmarc, overall });

const PASS = auth('pass', 'pass', 'pass', 'pass');
const FAIL = auth('fail', 'fail', 'fail', 'fail');

const rules = (trusted: string[] = [], blocked: string[] = []): LinkRuleSets => ({
  trusted: new Set(trusted),
  blocked: new Set(blocked),
});

describe('assessEmailSecurity — the level', () => {
  // THE top level: authenticated AND nothing points away from the sender.
  it('is verified when auth passes and every link stays on the sender domain', () => {
    const a = assessEmailSecurity({
      fromName: 'Sarv', fromAddress: 'billing@sarv.com', authStatus: PASS,
      html: '<a href="https://app.sarv.com/invoice">View invoice</a>',
    });
    expect(a.level).toBe('verified');
  });

  // A newsletter that passes DMARC but links to its CDN is REAL but not
  // "everything here is the sender" — the distinction the two green-ish
  // levels exist to make.
  it('is authenticated, not verified, when auth passes but links go elsewhere', () => {
    const a = assessEmailSecurity({
      fromName: 'Shop', fromAddress: 'news@shop.com', authStatus: PASS,
      html: '<a href="https://cdn.tracker.io/x">Shop now</a>',
    });
    expect(a.level).toBe('authenticated');
  });

  // Most small senders publish no DMARC. That is "cannot confirm", which is
  // not the same thing as "suspicious", and must never be amber.
  it('is unverified when no auth verdict exists and nothing is wrong', () => {
    const a = assessEmailSecurity({ fromName: 'Ravi', fromAddress: 'ravi@example.org', html: '<p>hi</p>' });
    expect(a.level).toBe('unverified');
    // SPF, DKIM and DMARC unknown — and the spam filter's "not scored" line,
    // which is also unknown rather than pass: an unscored row must never read
    // as clean.
    expect(a.checks.filter((c) => c.status === 'unknown').map((c) => c.id).sort()).toEqual(['dkim', 'dmarc', 'spam', 'spf']);
  });

  // The classic tell: text names one domain, href goes to another.
  it('is caution when a link says one domain and points to another', () => {
    const a = assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org',
      html: '<a href="https://evil.ru/login">paypal.com</a>',
    });
    expect(a.level).toBe('caution');
    expect(a.untrustedLinks).toEqual([{ shown: 'paypal.com', actual: 'evil.ru' }]);
  });

  it('is caution on SPF softfail even with a clean body', () => {
    const a = assessEmailSecurity({
      fromName: 'X', fromAddress: 'x@example.org', html: '<p>hi</p>',
      authStatus: auth('softfail', 'none', 'none', 'none'),
    });
    expect(a.level).toBe('caution');
  });

  // THE authoritative signal. A failing DMARC is not a heuristic — the domain
  // owner said "reject". Nothing in the body can soften it.
  it('is danger when authentication fails, whatever the body says', () => {
    const a = assessEmailSecurity({
      fromName: 'Bank', fromAddress: 'alerts@bank.com', authStatus: FAIL,
      html: '<a href="https://bank.com/x">bank.com</a>',
    });
    expect(a.level).toBe('danger');
  });

  it('is danger when the display name impersonates another domain', () => {
    const a = assessEmailSecurity({
      fromName: 'PayPal <service@paypal.com>', fromAddress: 'x@evil.ru', html: '<p>hi</p>',
    });
    expect(a.level).toBe('danger');
    expect(a.checks.find((c) => c.id === 'sender')?.status).toBe('fail');
  });

  // Regression: with such a mark in front of it, the reader saw the false link and no warning.
  it.each(['<![CDATA[ x >', '<!-- x --!>', '<!>'])('sees a deceptive link after %s', (mark) => {
    const a = assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org', authStatus: PASS,
      html: `<p>hi</p>${mark}<a href="https://evil.example/x">https://paypal.com</a>`,
    });
    expect(a.level).toBe('caution');
  });

  // Breaks: a false link written as a logo gives no warning, or an honest logo gives one.
  it.each([
    ['https://evil.example/', 'www.paypal.com', 'caution'],
    ['https://www.example.org/', 'Acme', 'verified'],
  ])('reads a logo with text in a CDATA section: %s', (href, text, level) => {
    const logo = `<svg><style><![CDATA[ .a > b { fill: red } ]]></style><foreignObject><p></p></foreignObject><text><![CDATA[${text}]]></text></svg>`;
    const a = assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org', authStatus: PASS,
      html: `<a href="${href}">${logo}</a><p>See www.paypal.com</p><a href="https://www.example.org/unsubscribe">Unsubscribe</a>`,
    });
    expect(a.level).toBe(level);
  });

  // Breaks: the data that a drawing program leaves in a logo is taken for the words of its link, and honest mail gets a warning.
  it('reads nothing in a logo that is not drawn', () => {
    const a = assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org', authStatus: PASS,
      html: '<a href="https://www.example.org/"><svg><metadata><![CDATA[<x:xmpmeta xmlns:x="adobe:ns:meta/">www.adobe.com</x:xmpmeta>]]></metadata><path d="M0 0"/></svg></a>',
    });
    expect(a.level).toBe('verified');
  });

  // Breaks: in a feed mail with a drawing, the address of a linked picture is taken for the words of its link, and honest news gets a warning.
  it('finds nothing false in a linked picture behind a mark', () => {
    const a = assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org', authStatus: PASS,
      html: '<svg><title>Planet</title><path d="M0 0"/></svg><a href="https://www.example.org/1"><![CDATA[<img src="https://pictures.example.net/p.png"> News]]></a>',
    });
    expect(a.level).toBe('verified');
  });

  // Regression: one link with a quoted font name in such a mail was enough for that warning.
  it('finds nothing false in a digest of linked pictures and titles', () => {
    const item = (site: string, title: string) => `<p><a href="https://${site}/1"><![CDATA[${title}]]></a></p>`;
    const a = assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org', authStatus: PASS,
      html: `<a href="https://example.org/" style="font-family:'Open Sans',Arial">Digest</a><svg><path d="M0 0h9v9H0z"/></svg>${item('alphatimes.net', '<img src="https://i0.wp.com/a.jpg"> Ten tips')}${item('gammaworld.io', 'Booking.com adds trains')}`,
    });
    expect(a.untrustedLinks).toEqual([]);
    expect(a.level).toBe('authenticated');
  });

  // Regression: the end tag in the title of the drawing was missed. The mail was "verified" and its link in no text of the app.
  it.each(['</svg>', '</td>'])('sees a deceptive link behind a drawing that ends in its title with %s', (end) => {
    const a = assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org', authStatus: PASS,
      html: `<table><tr><td><svg><title><![CDATA[ > ${end} ]]></title><![CDATA[ x > <a href="https://evil.example/x">https://www.paypal.com</a> ]]></svg></td></tr></table>`,
    });
    expect(a.level).toBe('caution');
  });

  // Regression: `</br />` above a logo with the data of a drawing program was enough for a false-link warning.
  it('finds nothing false in a logo below an end tag with a slash', () => {
    const a = assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org', authStatus: PASS,
      html: '<p>Dear Ravi,</br />thanks</p><a href="https://www.example.org/"><svg><metadata><![CDATA[<x:xmpmeta xmlns:x="adobe:ns:meta/">https://www.adobe.com</x:xmpmeta>]]></metadata><path d="M0 0"/></svg></a>',
    });
    expect(a.level).toBe('verified');
  });

  // Regression: a mail that can be read in several ways had each link two or three times, and "6 links leave example.org" for three.
  it('counts each link once however a mail can be read', () => {
    const detail = (doubt: string) => assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org', authStatus: PASS,
      html: `${doubt}<a href="https://alphatimes.net/1">Ten tips</a><p><![CDATA[<b>Grind it fresh.</b>]]></p>`,
    }).checks.find((check) => check.id === 'links')?.detail;
    expect(detail('')).toContain('1 link leaves');
    expect(detail('<svg><p></p></svg>')).toBe(detail(''));
  });

  // Breaks: a mail with a link to another site is "verified", because the link is there in one way of reading it only.
  it('is not verified when a link in any way of reading it leaves the sender', () => {
    const a = assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org', authStatus: PASS,
      html: '<a href="https://example.org/">Home</a><svg><p/><![CDATA[ > <style> ]]></svg><a href="https://alphatimes.net/1">Ten tips</a>',
    });
    expect(a.level).toBe('authenticated');
  });

  // Breaks: of the ways a mail can be read only the first is checked. The bank is the text of the link in the last.
  it('warns of a false link in any way a mail can be read', () => {
    const a = assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org', authStatus: PASS, spamScore: 6, spamReasons: '[]',
      html: '<a href="https://evil.example/x"><svg><p/><text><![CDATA[<b>https://www.paypal.com]]></text></svg></a>',
    });
    // The spam score is a warning in each way: the one with the false link has to be told of.
    expect(a.level).toBe('caution');
    expect(a.untrustedLinks).toHaveLength(1);
  });

  // Auth pass must NOT launder a deceptive link: a compromised legitimate
  // account passes SPF/DKIM/DMARC perfectly and phishes anyway.
  it('does not let a passing auth hide a deceptive link', () => {
    const a = assessEmailSecurity({
      fromName: 'Ravi', fromAddress: 'ravi@example.org', authStatus: PASS,
      html: '<a href="https://evil.ru/login">paypal.com</a>',
    });
    expect(a.level).toBe('caution');
  });
});

describe('assessEmailSecurity — trust and block rules', () => {
  const html = '<a href="https://track.mailer.io/r/1">shop.com</a>';
  const key = linkRuleKey('shop.com', 'shop.com', 'mailer.io');

  // THE feature: a vetted pair stops being a warning — for this sender.
  // CHANGED: this asserted `authenticated`. Trusting the pair lifted the
  // message out of caution and then withheld the top level for the very link
  // it had just forgiven, which reads as the setting being ignored. The
  // library now honours the rule in the level too.
  it('a trusted pair no longer flags the message, and reaches the top level', () => {
    const a = assessEmailSecurity({
      fromName: 'Shop', fromAddress: 'news@shop.com', authStatus: PASS, html, rules: rules([key]),
    });
    expect(a.level).toBe('verified');
    expect(a.untrustedLinks).toEqual([]);
    expect(a.checks.find((c) => c.id === 'links')?.detail).toMatch(/1 pair you trust/);
    // Regression: it must still SAY the link left shop.com. "Every link stays
    // on shop.com" would be a plain untruth about a link going to mailer.io.
    expect(a.checks.find((c) => c.id === 'links')?.detail).toMatch(/1 link leaves shop\.com/);
  });

  // Scoped to the sender on purpose: the same redirect from a different
  // sender is a different question, and must still be flagged.
  it('a trust rule for one sender does not cover another sender', () => {
    const a = assessEmailSecurity({
      fromName: 'Other', fromAddress: 'news@other.com', html, rules: rules([key]),
    });
    expect(a.level).toBe('caution');
  });

  it('a blocked pair forces danger', () => {
    const a = assessEmailSecurity({
      fromName: 'Shop', fromAddress: 'news@shop.com', authStatus: PASS, html, rules: rules([], [key]),
    });
    expect(a.level).toBe('danger');
    expect(a.blockedLinks).toHaveLength(1);
  });

  it('keys are case-insensitive', () => {
    expect(linkRuleKey('Shop.COM', 'Shop.com', 'Mailer.IO')).toBe('shop.com|shop.com|mailer.io');
  });
});

describe('the badge and its evidence agree', () => {
  const SENDER = { fromName: 'Alice', fromAddress: 'alice@acme.example', authStatus: PASS };
  const linksRow = (html: string): string =>
    assessEmailSecurity({ ...SENDER, html }).checks.find((c) => c.id === 'links')?.detail ?? '';

  // THE reported bug: two messages, seven identical green ticks, two
  // different badges — "Verified" on one and "Authenticated" on the next,
  // with nothing on screen saying which fact separated them. The level turns
  // on whether links LEAVE the sender's domain; the Links row reported only
  // whether any link lied about where it goes.
  it('says which links left the domain, so two tick lists stop looking identical', () => {
    const home = '<a href="https://acme.example/doc">Our doc</a>';
    const away = '<a href="https://docs.google.com/d/1">The doc</a>';

    expect(assessEmailSecurity({ ...SENDER, html: home }).level).toBe('verified');
    expect(assessEmailSecurity({ ...SENDER, html: away }).level).toBe('authenticated');

    expect(linksRow(home)).toContain('every link stays on acme.example');
    expect(linksRow(away)).toContain('1 link leaves acme.example');
    expect(linksRow(away)).toContain('google.com');
  });

  // Regression: the summary asserted "every link stays on the sender's own
  // domain" over a message that contained no links at all — a check reported
  // as passed that never ran. Most personal mail is this shape.
  it('does not claim a link check on a message with no links', () => {
    expect(linksRow('<p>Just a note.</p>')).toBe('The sender wrote no links in this message');
    expect(LEVEL_COPY.verified.summary).not.toContain('every link');
  });
});

describe('parseAuthStatus', () => {
  it('returns null for missing or unreadable input rather than throwing', () => {
    expect(parseAuthStatus(null)).toBeNull();
    expect(parseAuthStatus('')).toBeNull();
    expect(parseAuthStatus('not json')).toBeNull();
    expect(parseAuthStatus('"a string"')).toBeNull();
  });

  it('fills missing fields with unknown', () => {
    expect(parseAuthStatus('{"spf":"pass"}')).toEqual({ spf: 'pass', dkim: 'unknown', dmarc: 'unknown', overall: 'none' });
  });
});

describe('worstLevel', () => {
  it('escalates to the worst message in a set', () => {
    expect(worstLevel(['verified', 'unverified', 'caution'])).toBe('caution');
    expect(worstLevel(['authenticated', 'danger', 'verified'])).toBe('danger');
    expect(worstLevel([])).toBe('verified');
  });
});

describe('firstFlaggedEmailId — where the one thread banner goes', () => {
  const clean = (id: string, date: number) => ({ id, date, fromName: 'A', fromAddress: 'a@example.org', rawBody: '<p>ok</p>' });
  const spoof = (id: string, date: number) => ({ id, date, fromName: 'PayPal <s@paypal.com>', fromAddress: 'x@evil.ru', rawBody: '<p>x</p>' });

  // THE bug the ThreadList comment records: pinning the banner to the oldest
  // message hid a newly arrived spoof. It must land on the offending message.
  it('picks the first flagged message by date, not the first message', () => {
    expect(firstFlaggedEmailId([clean('a', 1), clean('b', 2), spoof('c', 3)])).toBe('c');
  });

  it('picks the earliest flagged when several are flagged', () => {
    expect(firstFlaggedEmailId([spoof('late', 9), clean('a', 1), spoof('early', 2)])).toBe('early');
  });

  // Breaks: a question about HTML in a text mail, which has no links, draws the thread's warning of a false one.
  it('finds no false link in a text mail', () => {
    const mail = { ...clean('a', 1), rawBody: 'Is this right? <a href="https://evil.example/">https://paypal.com</a>' };
    expect(firstFlaggedEmailId([{ ...mail, contentType: 'html' }])).toBe('a');
    expect(firstFlaggedEmailId([{ ...mail, contentType: 'text' }])).toBeNull();
  });

  it('is null when nothing in the thread warrants a banner', () => {
    expect(firstFlaggedEmailId([clean('a', 1), clean('b', 2)])).toBeNull();
  });

  // Regression: a sender the user trusts must not keep drawing the thread's
  // warning banner — "I trust this sender" would appear to do nothing.
  it('passes over a trusted sender, whose authenticated mail raises no banner', () => {
    const bank = (id: string, date: number) => ({
      id, date, fromName: 'Axis Bank Alerts', fromAddress: 'alerts@unlisted-bank.example', rawBody: '<p>ok</p>',
      authStatus: JSON.stringify({ spf: 'pass', dkim: 'pass', dmarc: 'pass', overall: 'pass' }),
    });
    expect(firstFlaggedEmailId([bank('a', 1)])).toBe('a');
    const trusted = (address?: string | null) => address === 'alerts@unlisted-bank.example';
    expect(firstFlaggedEmailId([bank('a', 1)], undefined, trusted)).toBeNull();
    // Trust in one sender does not hide another's spoof in the same thread.
    expect(firstFlaggedEmailId([bank('a', 1), spoof('b', 2)], undefined, trusted)).toBe('b');
  });

  it('does not mutate the caller’s array order', () => {
    const arr = [clean('b', 2), clean('a', 1)];
    firstFlaggedEmailId(arr);
    expect(arr.map((e) => e.id)).toEqual(['b', 'a']);
  });
});

describe('assessEmailSecurity — DMARC is the authoritative verdict', () => {
  // THE false positive, from the live mailbox: Axis Bank, IHG and CII mail with
  // spf=pass dkim=fail dmarc=pass went RED. A forwarder broke one signature;
  // DMARC still aligned. Red on a bank statement teaches the reader to ignore red.
  it('does not go red when DKIM fails but DMARC passes', () => {
    const a = assessEmailSecurity({
      fromName: 'Axis Bank', fromAddress: 'info@alerts.axisbankmail.bank.in',
      authStatus: auth('pass', 'fail', 'pass', 'fail'),
      html: '<p>statement</p><a href="https://cdn.axisbankmail.net/s">View statement</a>',
    });
    expect(a.level).toBe('authenticated');
    expect(a.checks.find((c) => c.id === 'dkim')?.status).toBe('warn'); // still visible
  });

  // Also from the live list: spf+dkim pass but DMARC FAIL means the domain that
  // authenticated is not the domain in From — alignment failed. That IS a spoof
  // signal, whatever the components say individually.
  it('goes red on DMARC fail even when SPF and DKIM both pass', () => {
    const a = assessEmailSecurity({
      fromName: 'Astra', fromAddress: 'ujwal@getastra.io',
      authStatus: auth('pass', 'pass', 'fail', 'fail'), html: '<p>pentest</p>',
    });
    expect(a.level).toBe('danger');
  });

  // The most valuable catch in the whole list: mail claiming to be from the
  // reader's OWN address, failing DMARC. Textbook spoof of your own domain.
  it('goes red on a spoof of the user’s own address', () => {
    const a = assessEmailSecurity({
      fromName: 'Ramesh', fromAddress: 'rc@sarv.com',
      authStatus: auth('softfail', 'none', 'fail', 'fail'), html: '<p>Disputed transaction is available</p>',
    });
    expect(a.level).toBe('danger');
  });

  // No DMARC verdict and one input failed: unsettled, not condemned.
  it('is caution, not danger, when one input fails and DMARC recorded nothing', () => {
    const a = assessEmailSecurity({
      fromName: 'Cloud', fromAddress: 'ashish@cloudsxpert.com',
      authStatus: auth('pass', 'fail', 'none', 'fail'), html: '<p>servers</p>',
    });
    expect(a.level).toBe('caution');
  });

  // No DMARC verdict and BOTH inputs failed: nothing vouches for the sender.
  it('is danger when both inputs fail and DMARC recorded nothing', () => {
    const a = assessEmailSecurity({
      fromName: 'X', fromAddress: 'x@example.org',
      authStatus: auth('fail', 'fail', 'none', 'fail'), html: '<p>hi</p>',
    });
    expect(a.level).toBe('danger');
  });

  // CHANGED on purpose: this asserted `authenticated`, on the reading that SPF
  // and DKIM together are the next-best proof. They are not proof of the sender:
  // each passes for a domain the SENDER picked, and the stored verdict does not
  // say which. Breaks: anyone with a domain of their own gets the confirmed
  // shield on mail "from" a firm that publishes no DMARC record.
  it.each([
    ['none', '<a href="https://cdn.x.io/a">go</a>'],
    ['none', '<p>every link stays home</p>'],
    ['unknown', '<p>hi</p>'],
  ])('is only unverified when SPF and DKIM pass and DMARC is %s', (dmarc, html) => {
    const a = assessEmailSecurity({
      fromName: 'Ops', fromAddress: 'accounts@smallfirm.example', authStatus: auth('pass', 'pass', dmarc, 'pass'), html,
    });
    expect(a.level).toBe('unverified');
    const detail = (id: string) => a.checks.find((c) => c.id === id)!.detail;
    // What did pass is still shown, and says whose word it is.
    expect(a.checks.filter((c) => c.status === 'pass').map((c) => c.id)).toEqual(expect.arrayContaining(['spf', 'dkim']));
    expect(detail('spf')).toContain('may not be the one in the sender’s address');
    expect(detail('dkim')).toContain('may not be the one in the sender’s address');
    expect(LEVEL_COPY[a.level].summary).not.toMatch(/DMARC|SPF|DKIM/);
  });

  // Breaks: the cap lets a real warning down to the harmless grey shield.
  it.each([
    ['a deceptive link', { html: '<a href="https://evil.example/x">paypal.com</a>' }, 'caution'],
    ['a borrowed name', { fromName: 'PayPal <service@paypal.com>' }, 'danger'],
  ])('still warns about %s without a DMARC result', (_case, over, level) => {
    const a = assessEmailSecurity({ fromAddress: 'x@smallfirm.example', authStatus: auth('pass', 'pass', 'none', 'pass'), html: '<p>hi</p>', ...over });
    expect(a.level).toBe(level);
  });

  // Breaks: genuine forwarded mail carries an amber warning on every open, with
  // nothing the reader can do about it, and they learn to ignore amber.
  it.each(['softfail', 'neutral'])('takes SPF %s under a DMARC pass as a note', (spf) => {
    const a = assessEmailSecurity({
      fromName: 'Bank', fromAddress: 'alerts@bank.example', authStatus: auth(spf, 'pass', 'pass', 'partial'), html: '<p>statement</p>',
    });
    expect(a.level).toBe('verified');
    const row = a.checks.find((c) => c.id === 'spf')!;
    expect(row.status).toBe('unknown');
    expect(row.detail).toBe(`SPF returned ${spf}, as it often does for forwarded mail. DMARC still confirmed the sender’s domain`);
  });

  // Breaks: the note above swallows the warning where nothing else vouches for the mail.
  it.each([['softfail', 'none'], ['neutral', 'unknown']])('still warns about SPF %s when DMARC is %s', (spf, dmarc) => {
    const a = assessEmailSecurity({ fromAddress: 'x@example.org', authStatus: auth(spf, 'pass', dmarc, 'partial'), html: '<p>hi</p>' });
    expect(a.level).toBe('caution');
    expect(a.checks.find((c) => c.id === 'spf')!.status).toBe('warn');
  });

  // Breaks: a forgery is waved through because only its SPF was soft.
  it('is still danger when DMARC failed', () => {
    expect(assessEmailSecurity({ fromAddress: 'x@bank.example', authStatus: auth('softfail', 'fail', 'fail', 'fail'), html: '<p>hi</p>' }).level).toBe('danger');
  });

  // Breaks: a shield claims SPF and DKIM passed on mail where one of them did not.
  it('claims DMARC only, in the levels that need a DMARC pass', () => {
    for (const level of ['verified', 'authenticated'] as const) {
      expect(LEVEL_COPY[level].summary).toContain('DMARC');
      expect(LEVEL_COPY[level].summary).not.toMatch(/SPF|DKIM/);
    }
  });

  // Breaks: "this message authenticated" is said of a message nothing vouched for.
  it('does not say a trusted sender’s message authenticated when it did not', () => {
    const sender = (authStatus?: string) => assessEmailSecurity({ fromAddress: 'ravi@example.org', html: '<p>hi</p>', trustedSender: true, authStatus })
      .checks.find((c) => c.id === 'sender')!.detail;
    expect(sender()).toBe('You trust this address. Nothing proves that this message came from it');
    expect(sender(PASS)).toBe('You trust this sender, and this message authenticated');
  });
});

describe('assessEmailSecurity — the spam filter’s stored verdict', () => {
  // The score is read back from the row, never recomputed: the headers it
  // needs are not stored, and the verdict shown must be the one that filed
  // the message.
  const spamReasons = JSON.stringify([
    { id: 'auth-failed', points: 3, detail: 'DMARC failed' },
    { id: 'fake-reply', points: 2, detail: 'Looks like a reply, but it is not replying to anything' },
  ]);

  // Filed as spam → the shield is at least caution, and the tooltip carries
  // the score with every reason, so "spam" is never a bare adjective.
  it('floors the level at caution and lists the reasons when the row was filed as spam', () => {
    const a = assessEmailSecurity({ fromName: 'X', fromAddress: 'x@shop.com', authStatus: PASS, spamScore: 5, spamReasons });
    expect(a.level).toBe('caution');
    expect(a.spam).toEqual({ verdict: 'spam', score: 5, reasons: JSON.parse(spamReasons) });
    const check = a.checks.find((c) => c.id === 'spam')!;
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('Scored 5');
    expect(check.detail).toContain('DMARC failed');
    expect(check.detail).toContain('not replying to anything');
  });

  // Spam is caution, not danger: what makes spam DANGEROUS (a failed DMARC, a
  // spoofed name) already scores danger on its own; the rest is unwanted, not
  // impersonation. A red shield on every newsletter blast would teach the
  // reader to ignore red.
  it('does not escalate spam to danger on its own, but never softens a danger either', () => {
    expect(assessEmailSecurity({ fromAddress: 'x@shop.com', authStatus: PASS, spamScore: 9, spamReasons: '[]' }).level).toBe('caution');
    expect(assessEmailSecurity({ fromAddress: 'x@shop.com', authStatus: FAIL, spamScore: 9, spamReasons: '[]' }).level).toBe('danger');
  });

  // A suspicious score is shown as a warning line without changing the level:
  // the filter did not file it, so the shield should not look like it did.
  it('shows a suspicious score as a warning without lowering the level', () => {
    const a = assessEmailSecurity({ fromAddress: 'billing@sarv.com', authStatus: PASS, spamScore: 3, spamReasons: '[]' });
    expect(a.level).toBe('verified');
    expect(a.checks.find((c) => c.id === 'spam')).toMatchObject({ status: 'warn', detail: expect.stringContaining('Scored 3') });
  });

  it('reports a clean score as a pass', () => {
    const a = assessEmailSecurity({ fromAddress: 'billing@sarv.com', authStatus: PASS, spamScore: 0, spamReasons: '[]' });
    expect(a.checks.find((c) => c.id === 'spam')).toMatchObject({ status: 'pass', detail: 'No spam signals in the headers' });
    expect(a.spam.verdict).toBe('clean');
  });

  // NULL means "never scored" (synced before the filter existed, or the
  // user's own outgoing mail) and must not read as clean OR as suspicious.
  it('says "not scored" for a row without a score, and never lowers the level for it', () => {
    const a = assessEmailSecurity({ fromAddress: 'billing@sarv.com', authStatus: PASS });
    expect(a.level).toBe('verified');
    expect(a.spam).toEqual({ verdict: null, score: null, reasons: [] });
    expect(a.checks.find((c) => c.id === 'spam')).toMatchObject({ status: 'unknown', detail: expect.stringContaining('Not scored') });
  });

  // One bad row must not crash the detail pane.
  it('tolerates malformed stored reasons', () => {
    const a = assessEmailSecurity({ fromAddress: 'x@shop.com', authStatus: PASS, spamScore: 5, spamReasons: 'not json' });
    expect(a.level).toBe('caution');
    expect(a.spam.reasons).toEqual([]);
  });

  // The thread banner lands on the first message that warrants one; a filed
  // spam message warrants one.
  it('makes firstFlaggedEmailId pick a spam-filed message', () => {
    const id = firstFlaggedEmailId([
      { id: 'clean', date: 1, fromAddress: 'a@sarv.com', authStatus: PASS },
      { id: 'spam', date: 2, fromAddress: 'b@shop.com', authStatus: PASS, spamScore: 5, spamReasons: '[]' },
    ]);
    expect(id).toBe('spam');
  });
});

describe('assessEmailSecurity — a message the user marked Not spam', () => {
  const filed = { fromName: 'Shop', fromAddress: 'news@shop.example', authStatus: PASS, html: '<p>sale</p>', spamScore: 6,
    spamReasons: JSON.stringify([{ id: 'bulk', points: 6, detail: 'SENTINEL reason' }]) };

  // Breaks: every open of a mail taken out of Spam says the spam filter flagged
  // it, and the only way to stop that is to trust everything the sender mails.
  it('stops counting the filter’s score, and says why', () => {
    expect(assessEmailSecurity(filed).level).toBe('caution');
    const a = assessEmailSecurity({ ...filed, spamUserVerdict: 'ham' });
    expect(a.level).toBe('verified');
    expect(a.checks.find((c) => c.id === 'spam')).toMatchObject({ status: 'pass', detail: 'You marked this Not spam' });
    expect(a.spam).toEqual({ verdict: null, score: null, reasons: [] });
  });

  // Breaks: "Not spam", a judgement of the content, also clears a forged sender or a lying link.
  it.each([
    ['failed authentication', { authStatus: FAIL }, 'danger'],
    ['a borrowed name', { fromName: 'PayPal <service@paypal.com>' }, 'danger'],
    ['a deceptive link', { html: '<a href="https://evil.example/x">paypal.com</a>' }, 'caution'],
  ])('keeps the warning about %s', (_case, over, level) => {
    expect(assessEmailSecurity({ ...filed, ...over, spamUserVerdict: 'ham' }).level).toBe(level);
  });

  // Breaks: "I marked this as spam" clears the filter's warning.
  it.each(['spam', null, undefined] as const)('changes nothing for the verdict %s', (spamUserVerdict) => {
    expect(assessEmailSecurity({ ...filed, spamUserVerdict })).toEqual(assessEmailSecurity(filed));
  });

  // Breaks: the thread's one banner sits on the overruled message instead of the real threat.
  it('is passed over when the thread’s banner is placed', () => {
    const overruled = { ...filed, id: 'a', date: 1, rawBody: '<p>sale</p>', spamUserVerdict: 'ham' as const };
    const spoof = { id: 'b', date: 2, fromName: 'PayPal <service@paypal.com>', fromAddress: 'x@evil.example', rawBody: '<p>hi</p>' };
    expect(firstFlaggedEmailId([overruled])).toBeNull();
    expect(firstFlaggedEmailId([overruled, spoof])).toBe('b');
    expect(firstFlaggedEmailId([{ ...overruled, spamUserVerdict: null }, spoof])).toBe('a');
  });

  // Breaks: the warning banner, which is handed these two fields, keeps the overruled score.
  it('gives the banner no findings for it', () => {
    expect(filterFindings({ ...filed, spamUserVerdict: 'ham' })).toEqual({ spamScore: null, spamReasons: null });
    expect(filterFindings(filed)).toEqual({ spamScore: 6, spamReasons: filed.spamReasons });
    expect(filterFindings({})).toEqual({ spamScore: null, spamReasons: null });
  });
});

describe('assessEmailSecurity — brand identity (BIMI)', () => {
  // Breaks: the row blames a DMARC failure nobody recorded.
  it('does not speak of DMARC when the server recorded none', () => {
    const brand = (dmarc: string) => assessEmailSecurity({ fromAddress: 'x@shop.example', html: '<p>hi</p>', authStatus: auth('pass', 'pass', dmarc, 'pass'),
      bimi: { status: 'verified', organization: 'Shop', issuer: 'DigiCert', detail: null } }).checks.find((c) => c.id === 'brand')!;
    expect(brand('none')).toMatchObject({ status: 'warn', detail: 'The domain publishes a logo. It is not shown, because nothing proves that this message came from the domain' });
    expect(brand('fail').detail).toContain('did not pass DMARC');
  });

  const verified = { status: 'verified' as const, organization: 'Example Inc', issuer: 'DigiCert Verified Mark RSA4096 SHA256 2021 CA1' };

  // The tick's evidence line: who vouched, for which domain.
  it('passes with the organisation and issuer when the certificate verified and the message passed DMARC', () => {
    const a = assessEmailSecurity({ fromAddress: 'news@brand.example', authStatus: PASS, bimi: verified });
    const brand = a.checks.find((c) => c.id === 'brand')!;
    expect(brand.status).toBe('pass');
    expect(brand.detail).toContain('Example Inc');
    expect(brand.detail).toContain('brand.example');
    expect(brand.detail).toContain('DigiCert');
  });

  // THE rule: the certificate says who owns the brand; only DMARC says this
  // message came from them. Without the pass, the tick and logo are withheld.
  it('warns, and withholds, when the certificate verified but this message did not pass DMARC', () => {
    const a = assessEmailSecurity({ fromAddress: 'news@brand.example', authStatus: FAIL, bimi: verified });
    expect(a.checks.find((c) => c.id === 'brand')).toMatchObject({ status: 'warn', detail: expect.stringContaining('withheld') });
  });

  it('reports a logo without a certificate as published, not verified', () => {
    const a = assessEmailSecurity({ fromAddress: 'news@brand.example', authStatus: PASS, bimi: { status: 'logo' } });
    expect(a.checks.find((c) => c.id === 'brand')).toMatchObject({ status: 'pass', detail: expect.stringContaining('without a Verified Mark Certificate') });
  });

  it('explains the absence of a mark for the other standings', () => {
    const detail = (bimi: Parameters<typeof assessEmailSecurity>[0]['bimi']) =>
      assessEmailSecurity({ fromAddress: 'a@x.example', authStatus: PASS, bimi }).checks.find((c) => c.id === 'brand');
    expect(detail(null)).toMatchObject({ status: 'unknown', detail: 'Not looked up yet' });
    expect(detail({ status: 'none' })).toMatchObject({ status: 'unknown', detail: expect.stringContaining('no BIMI record') });
    expect(detail({ status: 'declined' })).toMatchObject({ status: 'unknown', detail: expect.stringContaining('declines') });
    expect(detail({ status: 'invalid', detail: 'p=none' })).toMatchObject({ status: 'unknown', detail: expect.stringContaining('p=none') });
    expect(detail({ status: 'error' })).toMatchObject({ status: 'unknown', detail: expect.stringContaining('retried') });
  });

  // Callers that do not deal in brand identity (the thread banner, old tests)
  // must not gain a line — and the level is never moved by it.
  it('adds no brand line when the caller did not ask, and never changes the level', () => {
    const without = assessEmailSecurity({ fromAddress: 'a@x.example', authStatus: PASS });
    expect(without.checks.some((c) => c.id === 'brand')).toBe(false);
    const withBrand = assessEmailSecurity({ fromAddress: 'a@x.example', authStatus: PASS, bimi: verified });
    expect(withBrand.level).toBe(without.level);
  });
});

describe('assessEmailSecurity — a mail that is shown with fewer tags', () => {
  // Breaks: the shield judges the mail as it was sent, and the reader shows
  // another one: a link that only the shown page has is warned of by nobody.
  it.each([
    ['the page that is shown', '<p>hi</p>', '<a href="https://evil.example/x">https://paypal.com</a>'],
    ['the mail itself', '<a href="https://evil.example/x">https://paypal.com</a>', '<p>hi</p>'],
  ])('reads the links of %s', (_, html, shown) => {
    vi.mocked(boundedHtml).mockReturnValueOnce(shown);
    const a = assessEmailSecurity({ fromAddress: 'a@x.example', authStatus: PASS, html });
    expect(boundedHtml).toHaveBeenLastCalledWith(html);
    expect(a.untrustedLinks).toEqual([{ shown: 'paypal.com', actual: 'evil.example' }]);
  });
});

describe('assessEmailSecurity — a body that has not been fetched', () => {
  // Regression: the seam dropped `bodyLoaded` on the floor, so the shield in
  // a collapsed row was assessed as if its links had been read and found
  // clean — `verified`, for a message nobody had downloaded. The library owns
  // the rule; what this pins is that Inbox actually asks for it.
  it('passes the flag through, and the level stops short of verified', () => {
    const loaded = assessEmailSecurity({ fromAddress: 'a@x.example', authStatus: PASS });
    const pending = assessEmailSecurity({
      fromAddress: 'a@x.example', authStatus: PASS, bodyLoaded: false,
    });
    expect(loaded.pending).toBe(false);
    expect(loaded.level).toBe('verified');
    expect(pending.pending).toBe(true);
    expect(pending.level).toBe('authenticated');
    expect(pending.checks.find((c) => c.id === 'links')?.status).toBe('unknown');
  });

  // The banner picks the message to warn on before any body is fetched, and a
  // pending assessment must not make it pick a clean one.
  it('does not make firstFlaggedEmailId flag an unfetched clean message', () => {
    expect(firstFlaggedEmailId([
      { id: 'a', date: 1, fromAddress: 'a@x.example', authStatus: PASS },
      { id: 'b', date: 2, fromAddress: 'b@x.example', authStatus: PASS },
    ])).toBeNull();
  });
});
