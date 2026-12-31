import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { extractDeterministicProfile } from '../../../src/contact-enrichment/deterministic-profile';
import { mineContactSignals } from '../../../src/contact-enrichment/phone-classifier';
import { extractSignals, setExtractorSignatureSplitter } from '../../../src/contact-enrichment/signal-extractor';
import { installNodeSignatureSplitter } from '../../../src/contact-enrichment/signature-splitter-node';
import { setSignatureSplitter } from '../../../src/contact-enrichment/zones';
import { htmlMiningWindow, htmlToPlainText } from '../../../src/utils/html-text';

/**
 * The mining pipeline exactly as the contact scan runs it: raw HTML -> window
 * -> plain text (hrefs kept) -> signal extraction. These are the shapes users
 * reported as "their signature has a personal number and it never reaches the
 * contact list", reproduced end to end so a fix in one stage cannot be undone
 * by the next.
 */

// Mirrors apps/desktop/electron/ipc/contacts-handlers.ts. Kept small so the
// fixtures below are comfortably over budget without megabytes of padding.
const BUDGET = 4 * 1024;
const mine = (rawHtml: string, from: string) => {
  const windowed = htmlMiningWindow(rawHtml, BUDGET);
  const text = htmlToPlainText(windowed, { keepLinkHrefs: true });
  return mineContactSignals([text], from);
};

const AMIT = 'amit.shukla@acme.in';
const AMIT_MOBILE = '+919876543210';
const RAVI_MOBILE = '+919000011111';

const amitSignature = `
  <p>Regards,</p>
  <p>Amit Shukla<br>Engineering Lead<br>M: +91 98765 43210<br>acme.in</p>`;

const quotedChain = (repeat: number) => `
  <div>On Mon, 2 Mar 2026 at 10:04, Ravi Menon &lt;ravi@vendor.co.in&gt; wrote:</div>
  <blockquote>
    ${'<p>Circling back on the revised timeline for the integration work.</p>'.repeat(repeat)}
    <p>Best,<br>Ravi Menon<br>Account Manager<br>M: +91 90000 11111</p>
  </blockquote>`;

describe('mining a top-posted reply', () => {
  // Regression: the scan used to convert only the LAST 12KB of a body. In a
  // reply the sender writes at the TOP, so their own signature sat above the
  // quoted chain and outside that window — the scan mined the chain instead and
  // the sender's own mobile never entered the contact list at all.
  it("finds the sender's own signature above a long quoted chain", () => {
    const reply = `<p>Thanks Ravi, looks good.</p>${amitSignature}${quotedChain(80)}`;
    expect(reply.length).toBeGreaterThan(BUDGET);

    const { phones } = mine(reply, AMIT);
    expect([...phones.keys()]).toContain(AMIT_MOBILE);
  });

  // Regression: proves the assertion above is about the window and not about
  // the fixture being small enough to fit — the old tail-only slice provably
  // cannot see this number.
  it('proves a tail-only window would have missed it', () => {
    const reply = `<p>Thanks Ravi, looks good.</p>${amitSignature}${quotedChain(80)}`;
    const { phones } = mine(reply.slice(-BUDGET), AMIT);
    expect([...phones.keys()]).not.toContain(AMIT_MOBILE);
  });

  // Regression: fixing the top-posted case must not lose the bottom-posted one.
  // A first message (no quote) carries its signature at the very end, which is
  // what the old tail-only window was built for.
  it('still finds a signature at the end of a long first message', () => {
    const long = `<div>${'<p>Detailed status update paragraph.</p>'.repeat(120)}</div>${amitSignature}`;
    expect(long.length).toBeGreaterThan(BUDGET);

    const { phones } = mine(long, AMIT);
    expect([...phones.keys()]).toContain(AMIT_MOBILE);
  });

  // Regression: the quoted correspondent's number is still evidence (quote
  // attribution credits it to its author elsewhere), but it must never outrank
  // the sender's own signature — that is how one person's mobile ends up on
  // another person's contact card.
  it("ranks the sender's own number above the one they quoted", () => {
    const reply = `<p>Thanks Ravi, looks good.</p>${amitSignature}${quotedChain(80)}`;
    const { scores } = mine(reply, AMIT);
    if (scores[RAVI_MOBILE] !== undefined) {
      expect(scores[AMIT_MOBILE]).toBeGreaterThan(scores[RAVI_MOBILE]);
    }
    expect(scores[AMIT_MOBILE]).toBeGreaterThan(0);
  });
});

describe('mining a click-to-call signature', () => {
  // Regression: a signature whose number lives only behind a tel: link.
  // html-to-text renders it as `Call me [tel:+91...]`, and the org-label rule
  // matched that `tel` and scored the number DOWN as a switchboard — the one
  // number the person deliberately made clickable.
  it('finds a number carried only by a tel: href and does not demote it', () => {
    const html = `
      <p>Regards,</p>
      <p>Amit Shukla<br>Engineering Lead<br>
      <a href="tel:+919876543210">Call me</a><br>
      <a href="mailto:amit.shukla@acme.in">amit.shukla@acme.in</a></p>`;

    const { phones, scores } = mine(html, AMIT);
    expect([...phones.keys()]).toContain(AMIT_MOBILE);
    // Same signature, same number, written out instead of linked: the linked
    // form must not be worth less than the plain one.
    const plain = mine(html.replace('<a href="tel:+919876543210">Call me</a>', '+91 98765 43210'), AMIT);
    expect(scores[AMIT_MOBILE]).toBeGreaterThanOrEqual(plain.scores[AMIT_MOBILE]);
  });

  // Regression: a tel: href inside the QUOTED chain of a top-posted reply is
  // someone else's call button. Un-penalising the URI must not turn it into
  // this sender's direct line.
  it('does not adopt a tel: href from the quoted chain as the sender\'s own', () => {
    const reply = `<p>Thanks.</p>${amitSignature}
      <blockquote>
        ${'<p>Earlier message text.</p>'.repeat(80)}
        <p>Ravi Menon<br><a href="tel:+919000011111">Call Ravi</a></p>
      </blockquote>`;
    const { scores } = mine(reply, AMIT);
    if (scores[RAVI_MOBILE] !== undefined) {
      expect(scores[AMIT_MOBILE]).toBeGreaterThan(scores[RAVI_MOBILE]);
    }
  });
});

// Converted HTML marks no quoted line, so with main's parser installed the signature of whoever is
// quoted is one more signature in the mail.
describe('mining an answer that quotes somebody the mail is not addressed to', () => {
  beforeEach(() => installNodeSignatureSplitter());
  afterEach(() => { setSignatureSplitter(null); setExtractorSignatureSplitter(null); });
  /** As Outlook and many phones write it: the quoted mail in plain paragraphs, no blockquote. */
  const answered = `<p>On Mon, 2 Mar 2026 at 10:04, Ravi Menon &lt;ravi@vendor.co.in&gt; wrote:</p><p>Here is the plan.</p>
    <p>Best regards,</p><p>Ravi Menon<br>Account Manager<br>M: +91 90000 11111</p>`;
  const mineAs = (html: string, others: Array<{ address: string; name?: string }> = []) =>
    [...mineContactSignals([htmlToPlainText(html, { keepLinkHrefs: true })], AMIT, { senderName: 'Amit Shukla', ownDomains: ['client.test'], others }).phones.keys()];

  // Breaks: Contacts shows the phone number of the person somebody answered as that somebody's office line.
  it('leaves the number to whoever the quote header names', () => {
    expect(mineAs(`<p>Thanks Ravi, looks good.</p>${amitSignature}${answered}`)).toEqual([AMIT_MOBILE]);
    expect(mineAs(`<p>Thanks.</p>${amitSignature}${answered}`, [{ address: 'me@client.test' }])).toEqual([AMIT_MOBILE]);
  });

  // Breaks: whoever writes below what they quote, or quotes their own earlier mail, loses their number.
  it('keeps the number of a sender who signs below the quote, or quotes themselves', () => {
    expect(mineAs(`${answered}<p>Fine with me.</p>${amitSignature}`)).toEqual([AMIT_MOBILE]);
    const own = `<div>On Mon, 2 Mar 2026 at 10:04, Amit Shukla &lt;${AMIT}&gt; wrote:</div><p>Did you see this?</p>${amitSignature}`;
    expect(mineAs(`<p>Any news?</p><p>Regards,<br>Amit</p>${own}`)).toEqual([AMIT_MOBILE]);
  });
});

// Outlook, Gmail and every signature tool write signatures as tables, often without space between the tags.
describe('reading a signature that is a table', () => {
  const FROM = 'arun.kumar@acme.example';
  const read = (signature: string) => {
    const text = htmlToPlainText(`<p>Hello Neha, the offer is attached.</p><p>Regards,</p>${signature}`, { keepLinkHrefs: true });
    const { fullName, title, organization } = extractDeterministicProfile(extractSignals(text, FROM), FROM);
    return { fullName, title, organization, phones: [...mineContactSignals([text], FROM).phones.keys()] };
  };
  const ROWS: string[][] = [['Arun Kumar'], ['Sales Manager'], ['Acme Technologies Ltd'], ['M:', '+91 98765 43210']];
  const table = (cell: (words: string) => string): string =>
    `<table>${ROWS.map((row) => `<tr>${row.map((words) => `<td>${cell(words)}</td>`).join('')}</tr>`).join('')}</table>`;
  const WHOLE = { fullName: 'Arun Kumar', title: 'Sales Manager', organization: 'Acme Technologies Ltd', phones: ['+919876543210'] };

  // Breaks: "Arun KumarSales ManagerAcme Technologies LtdM:+91 98765 43210" has no name, no
  // title and no company in it, and Contacts stays empty for everybody who signs so.
  it.each([
    ['words in its cells', table((words) => words)],
    ['a paragraph in each cell', table((words) => `<p class="MsoNormal">${words}<o:p></o:p></p>`)],
    ['a logo and a line beside it', `<table><tr><td><img src="https://x.example/l.png"></td><td>|</td><td>${table((words) => words)}</td></tr></table>`],
    ['name and title side by side', `<table><tr><td><p>Arun Kumar</p></td><td><p>Sales Manager</p></td></tr><tr><td><p>Acme Technologies Ltd</p></td><td><p>M: +91 98765 43210</p></td></tr></table>`],
  ])('finds the name, title, company and number with %s', (_name, signature) => {
    expect(read(signature)).toEqual(WHOLE);
  });

  // Breaks: a mobile and the landline in the row below read as one long number, and neither is found.
  it('keeps two numbers in two rows apart', () => {
    const signature = '<table><tr><td>Arun Kumar</td><td>|</td><td>98765 43210</td></tr><tr><td>022 4000 1234</td></tr></table>';
    expect(read(signature).phones).toContain('+919876543210');
  });
});
