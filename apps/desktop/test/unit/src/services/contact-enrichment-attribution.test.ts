// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The enrichment window with mail whose signature is not the sender's. What
 * breaks if this fails: an outside person is shown at the user's own company,
 * and the AI is paid to say so.
 */
const ai = vi.hoisted(() => ({ getDefaultProvider: vi.fn(), makeAICompletion: vi.fn() }));
vi.mock('../../../../src/services/ai-service', () => ai);

const RAJ = 'raj@client.test';
const SIGNATURE = 'Please send the quote as discussed on the phone.\n\nRegards,\nPriya Sharma\nProduct Specialist\nAcme\nOffice: +91 141 456 7890\nwww.acme.test';
const context = { senderName: 'Raj Seth', ownDomains: ['acme.test'], others: [] };
const contacts = { get: vi.fn(), recentInbound: vi.fn(), applyEnrichment: vi.fn(), recordEnrichmentWatermark: vi.fn() };

const contactAt = (email: string) => contacts.get.mockResolvedValue({ success: true, data: { id: 'c1', email, name: 'Raj Seth' } });
const mailWith = (body: string, signatureContext: unknown = context) =>
  contacts.recentInbound.mockResolvedValue({ success: true, data: [{ id: 'm1', date: 1_770_000_000, cleanBody: body, signatureContext }] });

beforeEach(() => {
  vi.clearAllMocks();
  ai.getDefaultProvider.mockReturnValue({ id: 'provider' });
  contacts.applyEnrichment.mockResolvedValue({ success: true });
  contacts.recordEnrichmentWatermark.mockResolvedValue({ success: true });
  window.electronAPI = { contacts } as unknown as typeof window.electronAPI;
});
const enrich = async () => (await import('../../../../src/services/contact-enrichment-service')).enrichContact({ contactId: 'c1' });

describe('enriching a contact from a signature that is not theirs', () => {
  it('finds nothing in a colleague\'s signature, and asks no AI', async () => {
    contactAt(RAJ);
    mailWith(SIGNATURE);
    expect(await enrich()).toEqual({ ok: false, reason: 'no_signals' });
    expect(ai.makeAICompletion).not.toHaveBeenCalled();
    expect(contacts.applyEnrichment).not.toHaveBeenCalled();
  });

  // Breaks: the AI names a company the contact's own signature does not, and it is saved.
  it('saves no other company\'s site from the AI\'s answer', async () => {
    contactAt(RAJ);
    mailWith('Please send the quote as discussed on the phone.\n\nRegards,\nRaj Seth\nBuying Manager\nClient Ltd\nwww.vendor.test');
    ai.makeAICompletion.mockResolvedValue(JSON.stringify({ designation: 'Buying Manager', companyName: 'Client Ltd', companyWebsite: 'https://www.vendor.test' }));
    expect((await enrich()).ok).toBe(true);
    expect(contacts.applyEnrichment.mock.calls[0][0].enrichment)
      .toMatchObject({ designation: 'Buying Manager', companyName: 'Client Ltd', companyWebsite: null });
  });

  // Breaks: a colleague's own card is emptied by the same rule.
  it('still reads a colleague\'s own signature', async () => {
    contactAt('priya@acme.test');
    mailWith(SIGNATURE, { ...context, senderName: 'Priya Sharma' });
    ai.makeAICompletion.mockResolvedValue(JSON.stringify({ designation: 'Product Specialist', companyWebsite: 'https://www.acme.test' }));
    expect((await enrich()).ok).toBe(true);
    expect(contacts.applyEnrichment.mock.calls[0][0].enrichment).toMatchObject({ designation: 'Product Specialist', companyWebsite: 'https://www.acme.test' });
  });

  // Breaks: a mail of just a few words and a plain text signature gives the
  // title "Regards Raj Seth Buying Manager".
  it('keeps the lines of a very short plain text mail', async () => {
    const short = 'Ok!\n\nRegards,\nRaj Seth\nBuying Manager';
    ai.getDefaultProvider.mockReturnValue(null);
    contactAt(RAJ);
    contacts.recentInbound.mockResolvedValue({ success: true, data: [{ id: 'm1', date: 1_770_000_000, cleanBody: 'Ok!', htmlBody: short, miningText: short, signatureContext: context }] });
    expect(await enrich()).toEqual({ ok: false, reason: 'no_provider', changed: true });
    expect(contacts.applyEnrichment.mock.calls[0][0].enrichment).toMatchObject({ fullName: 'Raj Seth', designation: 'Buying Manager' });
  });
});
