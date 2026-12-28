import freeEmailDomains from 'free-email-domains';
import { afterEach, describe, expect, it } from 'vitest';

import {
  companyDomainsOf, holdsWords, isSomeoneElsesSignature, withoutForeignFacts, type SignatureContext,
} from '../../../src/contact-enrichment/attribution';
import { extractDeterministicProfile } from '../../../src/contact-enrichment/deterministic-profile';
import { classifyDomainPhones, mineAttributedPhones, mineContactSignals, withoutInsideNumbers, type SenderPhones } from '../../../src/contact-enrichment/phone-classifier';
import { isPublicMailDomain } from '../../../src/contact-enrichment/public-domains';
import { parseEnrichmentResponse } from '../../../src/contact-enrichment/response-parser';
import { extractSignals, mergeSignals, setExtractorSignatureSplitter } from '../../../src/contact-enrichment/signal-extractor';

// The user works at Acme (acme.test). Raj is outside, at a client.
const RAJ = 'raj.seth@client.test';
const OFFICE = '+911414567890';
const COLLEAGUE = `Regards,
Priya Sharma
Product Specialist
Acme
Office: +91 141 456 7890
www.acme.test`;
const RAJS_OWN = `Regards,
Raj Seth
Buying Manager
Client Technologies Ltd
M: +91 98290 12345
www.client.test`;
const known: SignatureContext = {
  senderName: 'Raj Seth', ownDomains: ['acme.test'],
  others: [{ address: 'me@acme.test', name: 'Asha Rao' }, { address: 'priya@acme.test', name: 'Priya Sharma' }],
};
const profile = (text: string, from: string, context?: SignatureContext) =>
  extractDeterministicProfile(extractSignals(text, from, context), from);

afterEach(() => setExtractorSignatureSplitter(null));

describe('a signature that shows the user\'s own company in mail from outside', () => {
  // Breaks: a client who answers above a colleague's signature is shown as
  // "Product Specialist at Acme", with Acme's office number and website.
  it('gives the outside sender none of it: company, title, site or phone', () => {
    const signals = extractSignals(`Please send the quote.\n\n${COLLEAGUE}`, RAJ, known);
    expect(signals).toMatchObject({ signatureBlock: null, phones: [], websites: [], titleCandidates: [] });
    expect(extractDeterministicProfile(signals, RAJ)).toMatchObject({ fullName: null, title: null, organization: null, website: null });
  });

  // Breaks: the colleague who really has that signature loses theirs.
  it('keeps it for a colleague', () => {
    const signals = extractSignals(COLLEAGUE, 'priya@acme.test', known);
    expect(signals.phones).toEqual([OFFICE]);
    expect(signals.websites).toEqual(['https://www.acme.test']);
    expect(extractDeterministicProfile(signals, 'priya@acme.test').title).toBe('Product Specialist');
  });

  // Breaks: dropping the quoted signature throws the sender's own away too.
  it('keeps the sender\'s own signature beside the quoted one', () => {
    setExtractorSignatureSplitter(() => [RAJS_OWN, COLLEAGUE]);
    const signals = extractSignals(`${RAJS_OWN}\n\n${COLLEAGUE}`, RAJ, known);
    expect(signals.phones).toEqual(['+919829012345']);
    expect(extractDeterministicProfile(signals, RAJ)).toMatchObject({
      fullName: 'Raj Seth', title: 'Buying Manager', organization: 'Client Technologies Ltd', website: 'https://www.client.test',
    });
  });

  it.each([
    // Breaks: the company is recognised in only one of the ways people write it.
    ['its name alone', 'Regards,\nPriya\nAcme'],
    ['its full name', 'Regards,\nPriya\nACME Cloud Pvt. Ltd.'],
    ['its name after a title', 'Regards,\nProduct Specialist, Acme'],
    ['its name after "at"', 'Regards,\nProduct Specialist at Acme'],
    ['its site', 'Regards,\nPriya\nacme.test/contact'],
    ['a subdomain', 'Regards,\nPriya\nhttps://careers.acme.test'],
    ['an address there', 'Regards,\nPriya\npriya@acme.test'],
  ])('recognises the company by %s', (_how, text) => {
    expect(isSomeoneElsesSignature(text, RAJ, known)).toBe(true);
  });

  it.each([
    // Breaks: another company, a place or a person is mistaken for the user's
    // company, and real contacts lose their details.
    ['a longer company name', 'Regards,\nRaj Seth\nAcmesoft Technologies Ltd'],
    ['a domain that only ends alike', 'Regards,\nRaj Seth\nwww.notacme.test'],
    ['a domain that only starts alike', 'Regards,\nRaj Seth\nwww.acme.test.client.test'],
    ['a city line', 'Regards,\nRaj Seth\nPune, Acme'],
    ['a person of that name', 'Regards,\nAcme Seth'],
  ])('does not mistake %s for it', (_what, text) => {
    expect(isSomeoneElsesSignature(text, RAJ, known)).toBe(false);
  });

  // Breaks: a user on a free provider has everybody on it treated as a colleague.
  it('knows no own company behind a free mail provider', () => {
    expect(companyDomainsOf(['me@gmail.com', 'Me@Mail.Acme.test', 'x@acme.test', 'broken'])).toEqual(['acme.test']);
  });
});

describe('another participant\'s signature', () => {
  const vendor = 'Regards,\nVikram Das\nSales Manager\n+91 98111 22333';
  const cc: SignatureContext = { senderName: 'Raj Seth', others: [{ address: 'vikram@vendor.test', name: 'Vikram Das' }] };

  // Breaks: a client who forwards the vendor's signature gets the vendor's
  // name, title and mobile.
  it('is not the sender\'s when it names somebody else on the message', () => {
    expect(extractSignals(vendor, RAJ, cc)).toMatchObject({ signatureBlock: null, phones: [] });
    expect(isSomeoneElsesSignature('Regards,\nvikram@vendor.test', RAJ, cc)).toBe(true);
  });

  // Breaks: the sender's own signature is refused because it names a colleague
  // too, or because the sender is on the recipient list themselves.
  it('stays the sender\'s when it holds their own name or address', () => {
    expect(isSomeoneElsesSignature('Regards,\nRaj Seth\nfor Vikram Das', RAJ, cc)).toBe(false);
    expect(isSomeoneElsesSignature('Regards,\nBuying\nraj.seth@client.test', RAJ, { others: [{ address: RAJ, name: 'Buying Desk' }] })).toBe(false);
    // One shared first name is not a person's name.
    expect(isSomeoneElsesSignature('Regards,\nVikram', RAJ, { others: [{ name: 'Vikram' }, {}] })).toBe(false);
  });

  // Breaks: a signature that shows only another company's site is credited to a
  // company sender who neither owns the site nor is named in it.
  it('is not a company sender\'s when it shows only another company\'s site', () => {
    expect(isSomeoneElsesSignature('Regards,\nV. Das\nhttps://www.vendor.test/team', RAJ)).toBe(true);
    expect(isSomeoneElsesSignature('Regards,\nV. Das\nhttps://www.vendor.test and www.client.test', RAJ)).toBe(false);
    expect(isSomeoneElsesSignature('Regards,\nV. Das\nhttps://linkedin.com/in/vdas', RAJ)).toBe(false);
  });

  // Breaks: a contact block with no sign-off is taken although it is a colleague's.
  it('is refused as an undelimited contact block too', () => {
    const block = `Raj, please call.\nPriya Sharma\nEngineer\nraj.seth@client.test\nwww.acme.test`;
    expect(extractSignals(block, RAJ).signatureBlock).not.toBeNull();
    expect(extractSignals(block, RAJ, known).signatureBlock).toBeNull();
  });
});

describe('a company sender', () => {
  // Breaks: a client's card links to somebody else's website, or lists an
  // address at another company as theirs.
  it('keeps only a website of their own domain', () => {
    expect(profile('Regards,\nRaj Seth\nwww.vendor.test', RAJ).website).toBeNull();
    expect(profile('Regards,\nRaj Seth\nwww.vendor.test\nshop.client.test', RAJ).website).toBe('https://shop.client.test');
    expect(profile('Regards,\nRaj Seth\nwww.client.test', 'raj@mail.client.test').website).toBe('https://www.client.test');
  });
});

describe('a free-mail sender', () => {
  const text = 'Regards,\nVikram Das\nSales Manager\nVendor Ltd\nAddress: 10 Market Road\nwww.vendor.test\nhttps://linkedin.com/company/vendor';
  const employer = { organization: 'Vendor Ltd', website: 'https://www.vendor.test', companyLinkedinUrl: 'https://linkedin.com/company/vendor' };
  const nobody = { organization: null, website: null, companyLinkedinUrl: null, companyAddress: null };

  // Breaks: somebody who forwards a signature from their Gmail is shown as
  // working at the company in it.
  it('gets an employer only from a signature with their own name or address', () => {
    expect(profile(text, 'rk99@gmail.com')).toMatchObject({ ...nobody, title: 'Sales Manager' });
    expect(profile(text, 'rk99@gmail.com', { senderName: 'Ravi Kumar' })).toMatchObject(nobody);
    expect(profile(text, 'rk99@gmail.com', { senderName: 'Vikram Das' })).toMatchObject(employer);
    expect(profile(text, 'vikram.das@gmail.com')).toMatchObject(employer);
    expect(profile(`${text}\nrk99@gmail.com`, 'rk99@gmail.com')).toMatchObject(employer);
  });

  const PETERS = 'Please find it below.\n\nBest regards,\nPeter Other\nSales Manager\nMobile +49 171 1230001\nwww.other.test';
  const PETERS_MOBILE = '+491711230001';

  // Breaks: Greta forwards Peter's signature from her Gmail, and her contact
  // card shows his title, his mobile number and his website as hers.
  it.each([['greta.free@gmail.com', 'Greta Free'], ['hanna.f@gmx.de', 'Hanna Free'], ['g77@gmail.com', null]])(
    '%s gets no title, phone or site from a signature that names somebody else', (from, senderName) => {
      const signals = extractSignals(PETERS, from, { senderName, ownDomains: ['acme.test'] });
      expect(signals).toMatchObject({ signatureBlock: null, phones: [], websites: [], titleCandidates: [] });
      expect(extractDeterministicProfile(signals, from)).toMatchObject({ fullName: null, title: null, website: null });
      // The scan, which writes the phone, reads it the same way.
      expect([...mineContactSignals([PETERS], from, { senderName, ownDomains: ['acme.test'] }).phones.keys()]).toEqual([]);
    });

  // Breaks: the rule above also takes away what is really theirs.
  it('keeps their own signature, and a number they simply wrote', () => {
    const own = extractSignals(PETERS, 'p.other77@gmail.com', { senderName: 'Peter Other' });
    expect(own.phones).toEqual([PETERS_MOBILE]);
    expect(extractDeterministicProfile(own, 'p.other77@gmail.com')).toMatchObject({ title: 'Sales Manager', website: 'https://www.other.test' });
    // Named by the address alone.
    expect(extractSignals(PETERS, 'peter@gmail.com', {}).phones).toEqual([PETERS_MOBILE]);
    const greta: SignatureContext = { senderName: 'Greta Free' };
    expect(extractSignals('Please call me on +91 98290 12345 today.', 'greta.free@gmail.com', greta).phones).toEqual(['+919829012345']);
    expect(extractSignals(`Please call me on +91 98290 12345 today.\n\n${PETERS}`, 'greta.free@gmail.com', greta).phones).toEqual(['+919829012345']);
  });

  // Breaks: everybody whose name has no word of three letters, which is most
  // people in China and many in Japan and Korea, loses their own title and phone.
  it.each([
    ['two short words', 'Bo Li', 'x88@gmail.com', 'Bo Li'],
    ['the family name first in From', 'Li, Bo', 'x88@gmail.com', 'Bo Li'],
    ['two Chinese characters', '王伟', 'x88@163.com', '王伟'],
    ['two Chinese characters beside the title', '王伟', 'x88@163.com', '王伟 销售经理'],
    ['one Chinese character each', '王 伟', 'x88@163.com', '王伟'],
    ['a Japanese name written without the space', '田中 誠', 'x88@yahoo.co.jp', '田中誠'],
    ['a Korean name', '민수', 'x88@gmail.com', '민수'],
    ['a Hindi name', 'रवि', 'x88@gmail.com', 'रवि कुमार'],
    ['accents in only one of the two', 'Jürgen Öz', 'x88@gmail.com', 'Jurgen Oz'],
    ['one short name on its own line', 'Bo', 'x88@gmail.com', 'Bo'],
    ['one of the names they go by', 'Wei\nBo Li', 'x88@gmail.com', 'Bo Li'],
    // The address is all there is.
    ['an address in one word', null, 'boli88@gmail.com', 'Bo Li'],
    ['an address in short words', null, 'bo.li@gmail.com', 'Bo Li'],
  ])('keeps their own signature when they are called by %s', (_what, senderName, from, signs) => {
    const signals = extractSignals(PETERS.replace('Peter Other', signs), from, { senderName });
    expect(signals.phones).toEqual([PETERS_MOBILE]);
    expect(extractDeterministicProfile(signals, from).title).toBe('Sales Manager');
  });

  // Breaks: a short name is found in anybody's signature, and Greta's mistake comes back for Bo.
  it.each([
    ['the start of a longer name', 'Bo Li', 'x88@gmail.com', 'Bo Lindgren'],
    ['another Chinese name', '王伟', 'x88@163.com', '李娜'],
    ['a longer Chinese name', '王伟', 'x88@163.com', '王伟明'],
    ['a short word in a line', 'Al', 'x88@gmail.com', 'Peter Al Other'],
    ['single letters', 'J D', 'x88@gmail.com', 'JD Other'],
    ['an address with digits only', null, '8812@qq.com', 'Peter 8812'],
    ['a short address', null, 'jd8@gmail.com', 'J D Other'],
  ])('does not take %s for theirs', (_what, senderName, from, signs) => {
    expect(extractSignals(PETERS.replace('Peter Other', signs), from, { senderName }).phones).toEqual([]);
  });

  // Breaks: an HTML signature that lost its spaces when it was converted no
  // longer names its sender, who loses the number in it.
  it('reads a name that was glued to the words around it', () => {
    const glued = 'See the update.RegardsBindu YagnikSales Manager+91 98290 12345';
    expect(extractSignals(glued, 'x88@gmail.com', { senderName: 'B. Yagnik' }).phones).toEqual(['+919829012345']);
    expect(extractSignals(glued, 'x88@gmail.com', { senderName: 'Greta Free' }).phones).toEqual([]);
  });

  // Breaks: Peter's details pasted without a "Regards" line above them still
  // give Greta his mobile number.
  it('reads a contact block without a sign-off the same way', () => {
    const block = 'The person to ask:\nPeter Other\nSales Manager\nMobile +49 171 1230001';
    expect(extractSignals(block, 'greta.free@gmail.com', { senderName: 'Greta Free' }).phones).toEqual([]);
    expect(extractSignals(block, 'peter.other@gmail.com', { senderName: 'Peter Other' }).phones).toEqual([PETERS_MOBILE]);
  });

  // Breaks: Peter's number reaches Greta's card through a colleague who quotes
  // her, or somebody who is only ever quoted loses their own number.
  it('credits a quoted free-mail author only with a signature that names them', () => {
    const quoting = (header: string) => `Thanks.\n\n${header}\n${PETERS}`;
    const minedFor = (header: string, author: string) =>
      [...(mineAttributedPhones([quoting(header)], 'x@other-place.test').get(author)?.keys() ?? [])];
    expect(minedFor('On Mon, 12 May 2025 at 10:00, Greta Free <greta.free@gmail.com> wrote:', 'greta.free@gmail.com')).toEqual([]);
    expect(minedFor('On Mon, 12 May 2025 at 10:00, Peter Other <po77@gmail.com> wrote:', 'po77@gmail.com')).toEqual([PETERS_MOBILE]);
    expect(minedFor('From: "Other, Peter" <po77@gmail.com>', 'po77@gmail.com')).toEqual([PETERS_MOBILE]);
    // No name in the header and none in the address: nothing vouches for it.
    expect(minedFor('On Mon, 12 May 2025, po77@gmail.com wrote:', 'po77@gmail.com')).toEqual([]);
    // The sender's own part goes by the sender's name.
    expect([...(mineAttributedPhones([PETERS], 'po77@gmail.com', { senderName: 'Peter Other' }).get('po77@gmail.com')?.keys() ?? [])]).toEqual([PETERS_MOBILE]);
    expect(mineAttributedPhones([PETERS], 'po77@gmail.com').size).toBe(0);
  });

  // Breaks: "Sales Manager" proves the signature belongs to sales@.
  it('does not read a shared mailbox\'s name as a person\'s', () => {
    expect(profile(text, 'sales@gmail.com')).toMatchObject(nobody);
  });

  // Breaks: the AI answers with the company the rules just refused.
  it('refuses that employer from the AI as well', () => {
    const answer = JSON.stringify({ companyName: 'Vendor Ltd', companyDomain: 'vendor.test', companyWebsite: 'https://www.vendor.test', designation: 'Sales Manager' });
    const owner = { address: 'rk99@gmail.com', ownDomains: [] };
    expect(parseEnrichmentResponse(answer, extractSignals(text, 'rk99@gmail.com'), owner))
      .toMatchObject({ companyName: null, companyDomain: null, companyWebsite: null, designation: 'Sales Manager' });
    expect(parseEnrichmentResponse(answer, extractSignals(text, 'rk99@gmail.com', { senderName: 'Vikram Das' }), owner))
      .toMatchObject({ companyName: 'Vendor Ltd', companyDomain: 'vendor.test' });
  });

  // Breaks: a newer signature without the sender's name hides the older one
  // that proves the employer, or the other way round lends it the proof.
  it('prefers, over several mails, the signature that is provably theirs', () => {
    const forwarded = extractSignals('Regards,\nAnita\nOther Ltd', 'vikram.das@gmail.com');
    const own = extractSignals(text, 'vikram.das@gmail.com');
    expect(forwarded.companyUnproven).toBe(true);
    const merged = mergeSignals([forwarded, own]);
    expect(merged.companyUnproven).toBeUndefined();
    expect(extractDeterministicProfile(merged, 'vikram.das@gmail.com').organization).toBe('Vendor Ltd');
    expect(mergeSignals([forwarded]).companyUnproven).toBe(true);
    expect(mergeSignals([]).signatureBlock).toBeNull();
  });
});

describe('whether a text shows a value', () => {
  // Breaks: a title, name or link counts as shown because its letters stand
  // inside another word, or as absent because it is spaced or wrapped differently.
  it.each([
    ['The doctor can meet in October.', 'CTO', false],
    ['Anna Berg, Director', 'CTO', false],
    ['Anna Berg, CTO', 'CTO', true],
    ['12 Market Road\nPune 411001', '12 Market Road, Pune - 411001', true],
    ['www.linkedin.com/in/anna-berg', 'linkedin.com/in/anna-berg', true],
    ['www.linkedin.com/in/anna-bergman', 'linkedin.com/in/anna-berg', false],
    ['RegardsAnna BergSales Manager', 'Sales Manager', true],
    ['ANDRÉ', 'Andre', true],
    ['', 'x', false],
    ['anything', ' – ', false],
  ])('%j and %j: %s', (text, value, shown) => {
    expect(holdsWords(text, value)).toBe(shown);
  });
});

describe('every free mail provider, not only Gmail', () => {
  const PROVIDERS = ['yahoo.in', 'yahoo.co.jp', 'hotmail.co.uk', 'fastmail.com', 'gmx.de', 'gmx.net', 'ymail.com', 'outlook.in', 'web.de', 'mail.ru'];
  const text = 'Regards,\nVikram Das\nSales Manager\nVendor Ltd\nwww.vendor.test';

  // Breaks: a baker who writes from yahoo.in loses her shop's site, or is given
  // the company of a signature she only forwarded.
  it.each(PROVIDERS)('%s is nobody\'s company', (host) => {
    const facts = { companyName: 'Das Bakery', companyDomain: 'dasbakery.test', companyWebsite: 'https://dasbakery.test' };
    expect(withoutForeignFacts(facts, { address: `meera@${host}`, ownDomains: ['acme.test'] })).toEqual(facts);
    expect(profile(text, `rk99@${host}`)).toMatchObject({ organization: null, website: null });
    expect(extractSignals(text, `rk99@${host}`).companyUnproven).toBe(true);
    // Breaks: a user at that provider has every client whose signature shows an
    // address there stripped of name, title, company and phone.
    expect(companyDomainsOf([`me@${host}`])).toEqual([]);
  });

  // Breaks: a company whose name merely starts like a provider's counts as one.
  it.each(['live.sarv.test', 'outlookgroup.com', 'gmx.example.com', 'yahoo-inc.com', 'livemint.com', 'acme.test', ''])('%s is not a provider', (host) => {
    expect(isPublicMailDomain(host)).toBe(false);
  });

  // Breaks: a well-known provider is missing in one more country. The big list
  // is only for this check; the window cannot load it.
  it('knows the providers of the free-email-domains list that exist in many countries', () => {
    const families = /^(?:yahoo|hotmail|live|outlook|gmx|msn|aol|yandex|fastmail)\.(?!edu\.)/;
    const known = (freeEmailDomains as string[]).filter((domain) => families.test(domain));
    expect(known.length).toBeGreaterThan(150);
    expect(known.filter((domain) => !isPublicMailDomain(domain))).toEqual([]);
  });
});

describe('numbers in a contact scan', () => {
  const sender = (email: string, phones: Record<string, number>): SenderPhones => ({
    email, domain: email.split('@')[1], phones: new Map(Object.entries(phones).map(([key, count]) => [key, { display: key, count }])),
  });
  const own = ['acme.test'];

  // Breaks: the scan writes the user's office number on every client who quotes it.
  it('does not credit the user\'s office number to an outside sender', () => {
    const mail = `Please send the quote.\n\n${COLLEAGUE}`;
    expect([...mineContactSignals([mail], RAJ).phones.keys()]).toEqual([OFFICE]);
    expect([...mineContactSignals([mail], RAJ, known).phones.keys()]).toEqual([]);
    const chain = `Ok.\n\nOn Mon, Raj <${RAJ}> wrote:\nRegards,\nPriya Sharma\nAcme\nOffice: +91 141 456 7890`;
    expect(mineAttributedPhones([chain], 'x@other.test', { ownDomains: own }).has(RAJ)).toBe(false);
    expect(mineAttributedPhones([chain], 'x@other.test').has(RAJ)).toBe(true);
  });

  // Breaks: a number typed into the body, which no signature rule sees, still
  // ends up on the client's card; or a client loses their own number because a
  // colleague quoted it once.
  it('leaves a number with whichever side carries it more often', () => {
    const senders = [sender('priya@acme.test', { [OFFICE]: 5, '+919829012345': 1 }), sender(RAJ, { [OFFICE]: 2, '+919829012345': 3 })];
    const kept = withoutInsideNumbers(senders, own);
    expect([...kept[1].phones.keys()]).toEqual(['+919829012345']);
    expect([...kept[0].phones.keys()]).toHaveLength(2);
    expect(classifyDomainPhones(kept).get(RAJ)).toEqual({ officePhone: null, directPhone: '+919829012345' });
    // Nothing to compare with: nothing is taken away.
    expect(withoutInsideNumbers(senders, [])).toBe(senders);
    expect(withoutInsideNumbers([senders[1]], own)).toEqual([senders[1]]);
  });
});

describe('withoutForeignFacts', () => {
  const at = (address: string, ownDomains: string[] | null = ['acme.test']) => ({ address, ownDomains });

  // Breaks: a stored or proposed profile keeps the user's company on an outsider.
  it('takes the user\'s company, and what came with it, off an outside contact', () => {
    const facts = {
      fullName: 'Raj Seth', designation: 'Product Specialist', department: 'Product', companyName: 'Acme', companyDomain: 'acme.test',
      companyWebsite: 'https://www.acme.test', companyAddress: '1 Main Road', companyPhone: OFFICE, personalPhone: '+919829012345',
    };
    const kept = withoutForeignFacts(facts, at(RAJ));
    expect(kept).toEqual({
      ...facts, designation: null, department: null, companyName: null, companyDomain: null, companyWebsite: null, companyAddress: null, companyPhone: null,
    });
    // Again changes nothing; a colleague keeps it all; the input is not touched.
    expect(withoutForeignFacts(kept, at(RAJ))).toEqual(kept);
    expect(withoutForeignFacts(facts, at('priya@acme.test'))).toEqual(facts);
    expect(facts.companyName).toBe('Acme');
  });

  // Breaks: one agent's title and mobile become the support address's own.
  it('leaves a shared mailbox no title and no direct line', () => {
    const facts = { designation: 'Support Lead', personalPhone: '+919829012345', whatsappNumber: '+919829012345', companyPhone: OFFICE, companyName: 'Client Ltd' };
    expect(withoutForeignFacts(facts, at('support@client.test')))
      .toEqual({ designation: null, personalPhone: null, whatsappNumber: null, companyPhone: OFFICE, companyName: 'Client Ltd' });
  });

  // Breaks: a company contact shows a site, a domain or an address of another company.
  it('drops another company\'s site and address, and keeps a personal free-mail address', () => {
    expect(withoutForeignFacts({ companyDomain: 'vendor.test', companyWebsite: 'https://vendor.test', personalEmail: 'v@vendor.test' }, at(RAJ)))
      .toEqual({ companyDomain: null, companyWebsite: null, personalEmail: null });
    const own = { companyDomain: 'client.test', companyWebsite: 'https://www.client.test/x', personalEmail: 'raj@gmail.com' };
    expect(withoutForeignFacts(own, at(RAJ))).toEqual(own);
    expect(withoutForeignFacts({ companyWebsite: 'https://', personalEmail: 'raj@hr.client.test' }, at(RAJ)))
      .toEqual({ companyWebsite: null, personalEmail: 'raj@hr.client.test' });
    // A free mailbox says nothing about its owner's company.
    expect(withoutForeignFacts({ companyWebsite: 'https://vendor.test' }, at('x@gmail.com'))).toEqual({ companyWebsite: 'https://vendor.test' });
  });

  // Breaks: while the accounts cannot be read, the user's own company is
  // written on outsiders because "unknown" was taken for "none".
  it('accepts no employer while the user\'s own company is unknown', () => {
    expect(withoutForeignFacts({ companyName: 'Acme', companyDomain: 'acme.test', designation: 'Buyer' }, at(RAJ, null)))
      .toEqual({ companyName: null, companyDomain: null, designation: 'Buyer' });
  });
});

// Breaks: one hostile signature line stalls the main process during a scan. At
// this size anything quadratic runs into the test's own time limit.
it('stays linear on a very long line', () => {
  const n = 100_000;
  const text = `Regards,\n${'acme'.repeat(n)}\n${'a-'.repeat(n)}\n${'acme.test'.repeat(n)}x\n${'www.a'.repeat(n)}`;
  expect(isSomeoneElsesSignature(text, RAJ, known)).toBe(false);
});
