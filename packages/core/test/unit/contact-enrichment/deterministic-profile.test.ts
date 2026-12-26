import { describe, expect, it } from 'vitest';

import { extractDeterministicProfile } from '../../../src/contact-enrichment/deterministic-profile';
import { extractSignals } from '../../../src/contact-enrichment/signal-extractor';

/**
 * What we can know with NO LLM. These assertions are the floor the contact card
 * should never fall below — they must hold with no AI provider configured.
 */

const profileOf = (body: string, from: string) =>
  extractDeterministicProfile(extractSignals(body, from), from);

describe('extractDeterministicProfile', () => {
  it('recovers name, title and company from a realistic signature', () => {
    const p = profileOf(`Hi team,

Regards!

Pooja Khatri
CBO
+91 9988-776-655
www.sarv.com | +91-9111-9111-00
Jaipur: IT-10, EPIP RIICO Industrial Area, Sitapura, Jaipur 302022`, 'pkh@sarv.com');

    expect(p.fullName).toBe('Pooja Khatri');
    expect(p.title).toMatch(/CBO/);
    // The website is explicit; an employer name must not be invented from it.
    expect(p.website).toBe('https://www.sarv.com');
    expect(p.organization).toBeNull();
  });

  it('takes a title that is NOT in the keyword list from the line after the name', () => {
    const p = profileOf(`Thanks,

Arun Iyer
Business Head, West
arun@acme.com`, 'arun@acme.com');
    expect(p.fullName).toBe('Arun Iyer');
    expect(p.title).toBe('Business Head, West');
  });

  it('picks up social profiles', () => {
    const p = profileOf(`Cheers,

Alex Roe
Engineer
https://www.linkedin.com/in/alexroe
https://github.com/alexroe`, 'alex@acme.com');
    // Exact, not a substring: a URL that merely CONTAINS the profile path
    // (another host, a redirector carrying it in a query) must not pass.
    expect(p.linkedinUrl).toBe('https://www.linkedin.com/in/alexroe');
    expect(p.githubUrl).toBe('https://github.com/alexroe');
  });

  it('never mistakes contact-detail lines for a name', () => {
    const p = profileOf(`Regards,

Tel: +91 98765 43210
support@acme.com
www.acme.com`, 'support@acme.com');
    expect(p.fullName).toBeNull();
  });

  it('does not invent an employer unrelated to the sending domain', () => {
    const p = profileOf(`Regards,

Alex Roe
Engineer
Some Unrelated Phrase`, 'alex@acme.com');
    expect(p.organization).toBeNull();
  });

  it('returns nulls rather than guesses when there is no signature', () => {
    const p = profileOf('Quick question — are we still on for Friday?', 'x@acme.com');
    expect(p.fullName).toBeNull();
    expect(p.title).toBeNull();
  });

  it('is safe on an empty body', () => {
    const p = profileOf('', 'x@acme.com');
    expect(p.fullName).toBeNull();
  });

  // Breaks: "Asha Rao | Manager" is read as one line that names nobody, or a bar
  // inside a word cuts it in two.
  it('takes a line apart at its bars, and only at bars with room around them', () => {
    const p = profileOf(`Regards,\n\nAsha Rao | Sales Manager${' '.repeat(120)}| Acme Ltd\t|\tDepartment: R|D | Plot 12, Ring Road |\n302022 Jaipur`, 'asha@acme.com');
    expect(p).toMatchObject({ fullName: 'Asha Rao', title: 'Sales Manager', organization: 'Acme Ltd', department: 'R|D', companyAddress: 'Plot 12, Ring Road\n302022 Jaipur' });
  });

  // Breaks: a word of the street before the number, or no number at all, makes an
  // address out of a sentence.
  it.each(['Road works until 2027', 'The road to Jaipur', '5road'])('finds no address in "%s"', (line) => {
    expect(profileOf(`Regards,\n\nAsha Rao\n${line}`, 'asha@acme.com').companyAddress).toBeNull();
  });

  // Breaks (ReDoS): one line of a stranger's signature freezes the app. Each of
  // these took about half a second for 32,000 characters and four times as long for
  // twice as many; a megabyte would take minutes.
  it.each([
    ['white space before no bar', `a${'\t'.repeat(1_000_000)}b`],
    ['bars without room', 'a|'.repeat(500_000)],
    ['bars with room', 'a | '.repeat(250_000)],
    ['a department of white space', `team-${'\t'.repeat(1_000_000)}\u2028x\u2028y`],
    ['a number that never ends', '0'.repeat(1_000_000)],
  ])('reads a signature line in linear time: %s', (_name, line) => {
    const signals = { ...extractSignals('Regards,\n\nAsha Rao', 'asha@acme.com'), signatureBlock: `Asha Rao\n${line}` };
    expect(extractDeterministicProfile(signals, 'asha@acme.com').fullName).toBe('Asha Rao');
  });
});
