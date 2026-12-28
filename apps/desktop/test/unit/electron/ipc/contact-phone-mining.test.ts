import { beforeEach, describe, expect, it, vi } from 'vitest';

// Phone mining at the end of a contact scan.
//
// Two things it must get right, both silent when wrong — the user just sees a
// contact card with no number:
//   1. The contact DIRECTORY is shared across accounts but `emails` is not, so
//      a person's signature may only exist in a mailbox other than the one the
//      scan was started from.
//   2. A reply is top-posted: the sender's own signature sits ABOVE the quoted
//      chain, so a body window taken from the end of the message reads somebody
//      else's sign-off.
//
// The handler is captured at registration and driven directly; only the
// module's own edges (electron, ../shared) are mocked, so the real mining and
// classification code from @sarvinbox/core runs.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  runtimes: [] as Array<[string, { storage: any }]>,
  primary: null as any,
  formerKeys: vi.fn((_accountId: string): string[] => []),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {}, shell: {}, app: { getPath: () => '/tmp' },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.primary,
  getStorageFor: (id: string) => h.runtimes.find(([rid]) => rid === id)?.[1].storage ?? null,
  getAllAccountRuntimes: () => h.runtimes,
}));
vi.mock('../../../../electron/services/contact-classification-service', () => ({
  refreshContactClassifications: vi.fn(() => 0),
}));
vi.mock('../../../../electron/services/contact-upkeep', () => ({ formerAccountKeys: h.formerKeys }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readOwnAddressNames: () => new Map([['me@mine.example', 'Me Myself']]) }));

import { registerContactsHandlers } from '../../../../electron/ipc/contacts-handlers';

const AMIT = 'amit.shukla@acme.in';
const AMIT_MOBILE = '+919876543210';

const SIGNATURE = `
  <p>Regards,</p>
  <p>Amit Shukla<br>Engineering Lead<br>M: +91 98765 43210<br>acme.in</p>`;

/** A reply longer than the 12KB conversion budget, signature at the TOP. */
const topPostedReply = (): string => {
  const quoted = `
    <div>On Mon, 2 Mar 2026 at 10:04, Ravi Menon &lt;ravi@vendor.co.in&gt; wrote:</div>
    <blockquote>
      ${'<p>Circling back on the revised timeline for the integration work.</p>'.repeat(300)}
      <p>Best,<br>Ravi Menon<br>Account Manager<br>M: +91 90000 11111</p>
    </blockquote>`;
  const reply = `<p>Thanks Ravi, looks good.</p>${SIGNATURE}${quoted}`;
  // Guard the fixture itself: if it ever shrinks under the budget the test
  // would pass without exercising the window at all.
  if (reply.length < 12 * 1024) throw new Error('fixture is under the conversion budget');
  return reply;
};

/** A mailbox: a contact list (shared — same rows for every account) plus mail. */
function fakeStorage(mail: Record<string, Array<{ date: number; raw_body: string | null }>> = {}, emails = 0) {
  return {
    recountContacts: vi.fn(async (_options: { create: boolean; formerKeys: string[] }) => ({ scanned: emails, changed: 0 })),
    getContactsCount: vi.fn(async () => 1),
    getContacts: vi.fn(async () => [{ id: 'c1', email: AMIT }]),
    getPhoneMiningState: vi.fn(() => new Map<string, { through: number; phones: Record<string, number> }>()),
    getNewestEmailDateBySender: vi.fn(() => new Map(
      Object.entries(mail).map(([email, rows]) => [email, Math.max(...rows.map((r) => r.date))]),
    )),
    getRecentInboundEmailsForContact: vi.fn(async (email: string) => mail[email.toLowerCase()] ?? []),
    setPhoneMiningState: vi.fn(),
    applyPhoneClassification: vi.fn(async (_email: string, _office: string | null, _direct: string | null) => false),
    applyLinkedInUrl: vi.fn(async (_email: string, _url: string) => {}),
    applyPersonalUrls: vi.fn(async () => {}),
    applyCompanyUrls: vi.fn(async () => {}),
  };
}

/** The (email, officePhone, directPhone) triples written back by the scan. */
const classified = (storage: ReturnType<typeof fakeStorage>) =>
  storage.applyPhoneClassification.mock.calls.map((c: any[]) => ({
    email: c[0], office: c[1], direct: c[2],
  }));

beforeEach(() => {
  h.handlers.clear();
  h.runtimes = [];
  h.primary = null;
  registerContactsHandlers();
});

const scan = () => h.handlers.get('contacts:scan')!();

// Breaks: a scan that found people says "No new contacts found", or the other way round.
it('counts the contacts a scan added', async () => {
  const storage = fakeStorage(); h.primary = storage;
  storage.getContactsCount.mockResolvedValueOnce(4).mockResolvedValueOnce(9);
  expect(await scan()).toMatchObject({ success: true, data: { totalContacts: 9, newContacts: 5, unreadMailboxes: 0 } });
  // Some were deleted meanwhile: none is new.
  storage.getContactsCount.mockResolvedValueOnce(9).mockResolvedValueOnce(8);
  expect(await scan()).toMatchObject({ data: { newContacts: 0 } });
});

/** A mailbox that remembers what mining wrote, as the directory does. */
function rememberingStorage(mail: Record<string, Array<Record<string, unknown> & { date: number; raw_body: string | null }>>, addresses = [AMIT]) {
  const storage = fakeStorage(mail);
  const state = new Map<string, { through: number; phones: Record<string, number> }>();
  const numbers = new Map<string, { office: string | null; direct: string | null }>();
  storage.getContacts.mockImplementation(async () => addresses.map((email) => ({ id: email, email })));
  storage.getPhoneMiningState.mockImplementation(() => new Map([...state].filter(([, { through, phones }]) => through > 0 || Object.keys(phones).length > 0)));
  storage.setPhoneMiningState.mockImplementation((email: string, through: number | null, phones: Record<string, number>) => { state.set(email, { through: through ?? 0, phones }); });
  storage.applyPhoneClassification.mockImplementation(async (email, office, direct) => {
    const had = numbers.get(email);
    numbers.set(email, { office, direct });
    return [office, direct].some((number) => !!number && number !== had?.office && number !== had?.direct);
  });
  return Object.assign(storage, { state, numbers, getContact: vi.fn(async (id: string) => (addresses.includes(id) ? { id, email: id } : null)) });
}
const signed = (name: string, ...numbers: string[]) => `<p>Hi</p><p>Regards,</p><p>${name}<br>Engineering Lead<br>${numbers.join('<br>')}<br>acme.in</p>`;

describe('mail whose text is not here yet', () => {
  // Breaks (LT-022): on a first sync, Scan runs before the texts are down, and nearly every contact
  // stays without a number for good, however often Scan is pressed.
  it('is read again by the next Scan', async () => {
    const mail = { [AMIT]: [{ date: 1_770_000_000, raw_body: null as string | null }] };
    const storage = rememberingStorage(mail);
    h.primary = storage;
    await scan();
    expect(storage.numbers.get(AMIT)?.direct ?? null).toBeNull();
    mail[AMIT]![0]!.raw_body = signed('Amit Shukla', 'M: +91 98765 43210');
    expect(await scan()).toMatchObject({ data: { numbersAdded: 1 } });
    expect(storage.numbers.get(AMIT)).toEqual({ office: null, direct: AMIT_MOBILE });
    // Read to the end now: the next Scan leaves it alone, and has nothing to tell.
    storage.getRecentInboundEmailsForContact.mockClear();
    expect(await scan()).toMatchObject({ data: { numbersAdded: 0 } });
    expect(storage.getRecentInboundEmailsForContact).not.toHaveBeenCalled();
  });

  // Breaks: a number that was found is wiped, because one more message arrived without its text,
  // or one of two accounts did not answer.
  it.each([
    ['a message without its text', (mail: Record<string, unknown[]>) => { mail[AMIT] = [{ date: 1_770_000_009, raw_body: null }]; }],
    ['an account that did not answer', (_mail: Record<string, unknown[]>, second: ReturnType<typeof fakeStorage>) => {
      second.getNewestEmailDateBySender.mockReturnValue(new Map([[AMIT, 1_770_000_009]]));
      second.getRecentInboundEmailsForContact.mockRejectedValue(new Error('locked'));
    }],
  ])('does not cost a number that was found before: %s', async (_what, happens) => {
    const mail: Record<string, any[]> = { [AMIT]: [{ date: 1_770_000_000, raw_body: signed('Amit Shukla', 'M: +91 98765 43210') }] };
    const storage = rememberingStorage(mail);
    const second = fakeStorage();
    h.primary = storage;
    h.runtimes = [['acct-a', { storage }], ['acct-b', { storage: second }]];
    await scan();
    happens(mail, second);
    mail[AMIT] = mail[AMIT]!.map((row) => (row.raw_body ? { ...row, raw_body: '<p>Thanks, that works for me. See you there.</p>' } : row));
    await scan();
    expect(storage.numbers.get(AMIT)).toEqual({ office: null, direct: AMIT_MOBILE });
    expect(storage.state.get(AMIT)).toEqual({ through: 0, phones: { [AMIT_MOBILE]: expect.any(Number) } });
  });

  // Breaks: a sender of photos, or of mail only their key opens, is read from the start on every Scan.
  it.each([{ body_empty: 1 }, { pgp_status: 'encrypted' }])('is not waited for where there is none (%j)', async (fact) => {
    const storage = rememberingStorage({ [AMIT]: [{ date: 1_770_000_000, raw_body: null, ...fact }] });
    h.primary = storage;
    await scan();
    expect(storage.state.get(AMIT)?.through).toBe(1_770_000_000);
  });

  // Breaks: one text that never comes makes every Scan read all of a contact's mail again, a quarter of a
  // minute for a thousand contacts; or the text that did come at last is never looked at.
  it('is looked at again only when a text has come', async () => {
    const mail: Record<string, any[]> = { [AMIT]: [{ date: 1_770_000_000, raw_body: null }, { date: 1_769_000_000, raw_body: signed('Amit Shukla', 'T: +91 11 4000 1111') }] };
    const storage = rememberingStorage(mail);
    const count = vi.fn((email: string) => ({ mails: mail[email]!.length, texts: mail[email]!.filter((row) => row.raw_body).length }));
    Object.assign(storage, { countInboundTexts: count });
    h.primary = storage;
    await scan();
    expect(storage.numbers.get(AMIT)?.direct).toBe('+911140001111');
    storage.getRecentInboundEmailsForContact.mockClear();
    await scan();
    expect(storage.getRecentInboundEmailsForContact).not.toHaveBeenCalled();
    expect(storage.numbers.get(AMIT)?.direct).toBe('+911140001111');
    // An account that cannot say how much there is may have the text by now.
    count.mockImplementationOnce(() => { throw new Error('locked'); });
    await scan();
    expect(storage.getRecentInboundEmailsForContact).toHaveBeenCalledOnce();
    mail[AMIT]![0].raw_body = signed('Amit Shukla', 'M: +91 98765 43210', 'M: +91 98765 43210');
    await scan();
    expect(storage.numbers.get(AMIT)?.direct).toBe(AMIT_MOBILE);
    expect(Object.keys(storage.state.get(AMIT)!.phones).filter((key) => key.startsWith('#'))).toEqual([]);
  });

  // Breaks: a contact whose texts are all missing loses the number a Scan found before.
  it('takes no number away while nothing of it is there', async () => {
    const storage = rememberingStorage({ [AMIT]: [{ date: 1_770_000_000, raw_body: null }] });
    Object.assign(storage, { countInboundTexts: () => ({ mails: 1, texts: 0 }) });
    storage.numbers.set(AMIT, { office: null, direct: AMIT_MOBILE });
    h.primary = storage;
    await scan();
    await scan();
    expect(storage.getRecentInboundEmailsForContact).toHaveBeenCalledOnce();
    expect(storage.numbers.get(AMIT)?.direct).toBe(AMIT_MOBILE);
  });

  // Breaks: a profile link is thrown away because another message is still on its way.
  it('does not cost a profile that was found', async () => {
    const storage = rememberingStorage({ [AMIT]: [
      { date: 1_770_000_000, raw_body: '<p>Hi</p><p>Regards,</p><p>Amit Shukla<br>Engineering Lead<br><a href="https://www.linkedin.com/in/amit-shukla">LinkedIn</a></p>' },
      { date: 1_770_000_001, raw_body: null },
    ] });
    h.primary = storage;
    await scan();
    expect(storage.applyLinkedInUrl).toHaveBeenCalledExactlyOnceWith(AMIT, expect.stringContaining('linkedin.com/in/amit-shukla'));
    expect(storage.numbers.has(AMIT)).toBe(false);
  });
});

describe('numbers after a review of one contact', () => {
  const find = (id: string) => h.handlers.get('contacts:findNumbers')!(undefined, id);
  const OFFICE = 'T: +91 11 4000 1111';
  const people = ['amit', 'bela', 'chen', 'dev'].map((name) => `${name}@acme.in`);

  // Breaks (LT-052): "Review signatures now" fills in title and company, and leaves the number that
  // stands in the same signature out until somebody presses Scan.
  it('are found without a Scan, and counted once', async () => {
    const storage = rememberingStorage({ [AMIT]: [{ date: 1_770_000_000, raw_body: signed('Amit Shukla', 'M: +91 98765 43210') }] }, [AMIT, 'other@else.test']);
    h.primary = storage;
    expect(await find(AMIT)).toEqual({ success: true, data: { numbersAdded: 1 } });
    expect(storage.numbers.get(AMIT)?.direct).toBe(AMIT_MOBILE);
    expect(await find(AMIT)).toEqual({ success: true, data: { numbersAdded: 0 } });
    // Nobody else's mail was read, and nobody else was written.
    expect(new Set(storage.getRecentInboundEmailsForContact.mock.calls.map(([email]) => email))).toEqual(new Set([AMIT]));
    expect([...storage.numbers.keys()]).toEqual([AMIT]);
    expect(await find('gone')).toEqual({ success: true, data: { numbersAdded: 0 } });
  });

  // Breaks: the company's switchboard is shown as the direct number of whoever is reviewed, because
  // the review saw only that one signature.
  it('are weighed against the colleagues\' signatures', async () => {
    const mail = Object.fromEntries(people.map((email, i) => [email, [{ date: 1_770_000_000, raw_body: signed(`Person ${email}`, OFFICE, `M: +91 98765 4321${i}`) }]]));
    const storage = rememberingStorage(mail, people);
    h.primary = storage;
    await scan();
    storage.numbers.clear();
    storage.state.delete('dev@acme.in');
    storage.applyPhoneClassification.mockClear();
    expect(await find('dev@acme.in')).toMatchObject({ success: true });
    expect(storage.numbers.get('dev@acme.in')).toEqual({ office: '+911140001111', direct: '+919876543213' });
  });

  // Breaks: a review that ends while Scan is running judges the contact alone, and the switchboard
  // of the company is shown as this person's own number.
  it('wait for a Scan that is under way', async () => {
    const mail = Object.fromEntries(people.map((email, i) => [email, [{ date: 1_770_000_000, raw_body: signed(`Person ${email}`, OFFICE, `M: +91 98765 4321${i}`) }]]));
    const storage = rememberingStorage(mail, people);
    h.primary = storage;
    let review: Promise<unknown> | undefined;
    storage.getContacts.mockImplementationOnce(async () => {
      review = find('dev@acme.in');
      return people.map((email) => ({ id: email, email }));
    });
    await scan();
    expect(await review).toMatchObject({ success: true });
    const written = classified(storage).filter(({ email }) => email === 'dev@acme.in');
    expect(written).toEqual([
      { email: 'dev@acme.in', office: '+911140001111', direct: '+919876543213' },
      { email: 'dev@acme.in', office: '+911140001111', direct: '+919876543213' },
    ]);
  });

  // Breaks: an error text of the database reaches the window, or a failed search reads as "no number".
  it('answer with a failure when the accounts cannot be read', async () => {
    const storage = rememberingStorage({});
    storage.getContact.mockRejectedValue(new Error('sentinel'));
    h.primary = storage;
    expect(await find(AMIT)).toMatchObject({ success: false, error: 'Could not look for phone numbers.' });
  });
});

describe('a signature quoted in somebody else\'s mail', () => {
  const RAVI = 'ravi@vendor.co.in';
  const quoting = `<p>Thanks Ravi, looks good.</p>${SIGNATURE}
    <p>On Mon, 2 Mar 2026 at 10:04, Ravi Menon &lt;${RAVI}&gt; wrote:</p>
    <p>Here is the plan.</p><p>Best regards,</p><p>Ravi Menon<br>Account Manager<br>M: +91 90000 11111<br>vendor.co.in</p>`;
  const mail = { [AMIT]: [{ date: 1_770_000_000, raw_body: quoting }], [RAVI]: [{ date: 1_770_000_000, raw_body: '<p>Fine with me. Ravi</p>' }] };

  // Breaks: the number of the person who was quoted is shown as the number of whoever quoted them.
  it('is its author\'s', async () => {
    const storage = rememberingStorage(mail, [AMIT, RAVI]);
    h.primary = storage;
    await scan();
    expect(storage.numbers.get(AMIT)).toEqual({ office: null, direct: AMIT_MOBILE });
    expect(storage.numbers.get(RAVI)).toEqual({ office: null, direct: '+919000011111' });
  });

  const review = (email: string) => h.handlers.get('contacts:findNumbers')!(undefined, email);
  const RAVI_MOBILE = '+919000011111';

  // Breaks: the number of somebody who is known only from a quote is gone after the next Scan, or after
  // a review, because the mail that quotes them is not read again.
  it('is kept by the next Scan and by a review', async () => {
    const storage = rememberingStorage(mail, [AMIT, RAVI]);
    h.primary = storage;
    await scan();
    storage.getRecentInboundEmailsForContact.mockClear();
    expect(await scan()).toMatchObject({ data: { numbersAdded: 0 } });
    expect(storage.getRecentInboundEmailsForContact).not.toHaveBeenCalled();
    expect(storage.numbers.get(RAVI)?.direct).toBe(RAVI_MOBILE);
    await review(RAVI);
    expect(storage.numbers.get(RAVI)?.direct).toBe(RAVI_MOBILE);
    // Found by an earlier version, which did not keep what it read in a quote.
    storage.state.clear();
    await review(RAVI);
    expect(storage.numbers.get(RAVI)?.direct).toBe(RAVI_MOBILE);
  });

  // Breaks: after a review of whoever quotes them, no Scan ever finds the number: their mail counts as read.
  it('is found by the Scan after a review of whoever quoted it', async () => {
    const storage = rememberingStorage(mail, [AMIT, RAVI]);
    h.primary = storage;
    await review(AMIT);
    expect([...storage.numbers.keys()]).toEqual([AMIT]);
    expect(await scan()).toMatchObject({ data: { numbersAdded: 1 } });
    expect(storage.numbers.get(RAVI)?.direct).toBe(RAVI_MOBILE);
  });

  // Breaks: an account that does not answer for a moment costs the people quoted in its mail their number.
  it('is kept while the mail that quotes it cannot be read, and once that mail is gone', async () => {
    const box: Record<string, any[]> = { ...mail };
    const storage = rememberingStorage(box, [AMIT, RAVI]);
    h.primary = storage;
    await scan();
    storage.getNewestEmailDateBySender.mockReturnValue(new Map([[AMIT, 1_770_000_009], [RAVI, 1_770_000_009]]));
    storage.getRecentInboundEmailsForContact.mockRejectedValueOnce(new Error('locked'));
    await scan();
    expect(storage.numbers.get(RAVI)?.direct).toBe(RAVI_MOBILE);
    box[AMIT] = [];
    await scan();
    expect(storage.numbers.get(RAVI)?.direct).toBe(RAVI_MOBILE);
    expect(storage.numbers.get(AMIT)?.direct).toBe(AMIT_MOBILE);
  });

  // Breaks: a number the whole company shares is taken for the direct number of whoever is reviewed, because
  // the colleague who has it too is known only from a quote.
  it('counts when a colleague is reviewed', async () => {
    const SHARED = 'M: +91 98000 00000';
    const [chen, dev] = ['chen@acme.in', 'dev@acme.in'] as const;
    const quote = `<p>Fine.</p><p>On Mon, 2 Mar 2026 at 10:04, Chen Li &lt;${chen}&gt; wrote:</p><p>Here it is.</p><p>Best regards,</p><p>Chen Li<br>Account Manager<br>${SHARED}<br>acme.in</p>`;
    const at = { date: 1_770_000_000 };
    const storage = rememberingStorage({
      'ann@else.test': [{ ...at, raw_body: quote }],
      [dev]: [{ ...at, raw_body: signed('Dev Nair', SHARED) }],
    }, ['ann@else.test']);
    h.primary = storage;
    await scan();
    storage.getContact.mockResolvedValue({ id: dev, email: dev });
    storage.numbers.clear();
    await review(dev);
    expect(storage.numbers.get(dev)).toEqual({ office: '+919800000000', direct: null });
    expect(storage.numbers.has(chen)).toBe(false);
  });

  // Breaks: a review leaves the number of the user's own colleague on somebody outside who quoted it.
  it('does not stay on a reviewed contact when it is the user\'s own colleague\'s', async () => {
    const storage = rememberingStorage({ [AMIT]: [{ date: 1_770_000_000, raw_body: signed('Amit Shukla', 'M: +91 98111 22233') }] });
    storage.state.set('kim@mine.example', { through: 1_770_000_000, phones: { '+919811122233': 5 } });
    storage.numbers.set(AMIT, { office: null, direct: '+919811122233' });
    h.primary = storage;
    await review(AMIT);
    expect(storage.numbers.get(AMIT)).toEqual({ office: null, direct: null });
  });

  // Breaks: reviewing one contact changes another one on the word of a single quotation.
  it('says nothing about its author when only the other one is reviewed', async () => {
    // A colleague, with the same office line under both signatures.
    const colleague = 'ravi@acme.in';
    const quote = quoting.replace(/acme\.in<\/p>/g, 'T: +91 11 4000 1111<br>acme.in</p>').replace(/vendor\.co\.in<\/p>/g, 'T: +91 11 4000 1111<br>acme.in</p>').replace(RAVI, colleague);
    const storage = rememberingStorage({ [AMIT]: [{ date: 1_770_000_000, raw_body: quote }] }, [AMIT, colleague]);
    h.primary = storage;
    expect(await h.handlers.get('contacts:findNumbers')!(undefined, AMIT)).toMatchObject({ data: { numbersAdded: 1 } });
    expect([...storage.numbers.keys()]).toEqual([AMIT]);
  });
});

// Breaks: in a big address book the numbers stop after the first few contacts, or the website of a
// company is filled in as the website of each of its people.
it('reads everybody of a big company, and keeps what they share apart', async () => {
  const people = Array.from({ length: 30 }, (_, i) => `p${i}@big.example`);
  const quiet = Array.from({ length: 30 }, (_, i) => `quiet${i}@other${i}.example`);
  const sites = Array.from({ length: 30 }, (_, i) => `solo${i}@solo${i}.example`);
  const at = { date: 1_770_000_000 };
  const storage = rememberingStorage(Object.fromEntries([
    ...people.map((email, i) => [email, [{ ...at, raw_body: signed(`Person ${i}`, 'T: +91 11 4000 1111', `M: +91 98765 43${200 + i}`, '<a href="https://www.big.example">www.big.example</a>') }]]),
    ...quiet.map((email) => [email, [{ ...at, raw_body: '<p>Fine with me, thank you very much for the quick answer.</p>' }]]),
    ...sites.map((email, i) => [email, [{ ...at, raw_body: signed(`Solo ${i}`, `<a href="https://twitter.com/solo${i}">Twitter</a>`) }]]),
  ]), [...people, ...quiet, ...sites]);
  h.primary = storage;
  expect(await scan()).toMatchObject({ data: { numbersAdded: 30, numbersFailed: false } });
  expect(people.map((email) => storage.numbers.get(email))).toEqual(people.map((_, i) => ({ office: '+911140001111', direct: `+919876543${200 + i}` })));
  expect(quiet.map((email) => storage.numbers.get(email))).toEqual(quiet.map(() => ({ office: null, direct: null })));
  expect(storage.applyCompanyUrls.mock.calls.map(([domain]: any[]) => domain)).toContain('big.example');
  expect(storage.applyPersonalUrls.mock.calls.filter(([email]: any[]) => people.includes(email))).toEqual([]);
});

// Breaks (LT-125): Scan reports success although no phone number could be looked for.
it('says when the search for numbers failed', async () => {
  const storage = fakeStorage(); h.primary = storage;
  storage.getContacts.mockRejectedValue(new Error('locked'));
  expect(await scan()).toMatchObject({ success: true, data: { numbersAdded: 0, numbersFailed: true } });
  // And the next one works again.
  storage.getContacts.mockResolvedValue([]);
  expect(await scan()).toMatchObject({ data: { numbersFailed: false } });
});

describe('recent inbound signature evidence', () => {
  it('keeps icon-only links in bounded owned HTML evidence despite a long clean body', async () => {
    const raw = `<p>Here is the update.</p><p>Regards,<br>Alice Doe<br>Engineering Lead<br>Acme Ltd<br><a href="https://www.linkedin.com/in/alice-doe"><img alt="LinkedIn"></a></p>`;
    const storage = {
      getContact: vi.fn(async () => ({ id: 'alice', email: 'alice@acme.example' })),
      getRecentInboundEmailsForContact: vi.fn(async () => [{ id: 'mail', date: 123, clean_body: 'A long clean body without the icon URL. '.repeat(5), raw_body: raw }]),
    };
    h.primary = storage;
    const response = await h.handlers.get('contacts:recentInbound')!(undefined, 'alice', 20);
    expect(response.success).toBe(true);
    expect(response.data[0].miningText).toContain('https://www.linkedin.com/in/alice-doe');
    expect(storage.getRecentInboundEmailsForContact).toHaveBeenCalledWith('alice@acme.example', 20, true);
  });

  // Breaks: "Review signatures now" finds nothing for whoever writes to another account than the one on screen (audit x-ai-1);
  // or the background review of one account reads another's mail.
  it('reads every open mailbox when no account is named, and only the named one otherwise', async () => {
    const mailbox = (id: string, date: number) => ({
      getContact: vi.fn(async () => ({ id: 'club', email: 'board@club.example' })),
      getRecentInboundEmailsForContact: vi.fn(async () => (date ? [{ id, date, raw_body: '<p>Regards,<br>Club Board</p>' }] : [])),
      getSenderEngagement: vi.fn(async () => ({ received: 0 })),
    });
    const active = mailbox('active', 0), other = mailbox('other', 5), third = mailbox('third', 9);
    h.primary = active;
    h.runtimes = [['acct-a', { storage: active }], ['acct-b', { storage: other }], ['acct-c', { storage: third }]];
    const ask = (accountId?: string) => h.handlers.get('contacts:recentInbound')!(undefined, 'club', 20, accountId);
    const all = await ask();
    expect(all.data.map((mail: { id: string }) => mail.id)).toEqual(['third', 'other']);
    expect(all.none).toBeUndefined();
    other.getRecentInboundEmailsForContact.mockClear();
    expect(await ask('acct-a')).toEqual({ success: true, data: [], none: 'no_inbound_mail' });
    expect(other.getRecentInboundEmailsForContact).not.toHaveBeenCalled();
  });

  // Breaks: the user's own mail is sent to the AI provider as somebody's signature (audit AI-25).
  it('hands out none of the user\'s own mail', async () => {
    const storage = { getContact: vi.fn(async () => ({ id: 'me', email: 'me@mine.example' })), getRecentInboundEmailsForContact: vi.fn(async () => [{ id: 'mine', date: 1 }]) };
    h.primary = storage;
    expect(await h.handlers.get('contacts:recentInbound')!(undefined, 'me', 20)).toEqual({ success: true, data: [], none: 'own_address' });
    expect(storage.getRecentInboundEmailsForContact).not.toHaveBeenCalled();
  });
});

describe('mining a top-posted reply', () => {
  // Regression: the scan converted only the LAST 12KB of a body, so in any
  // reply longer than that the sender's own signature — which sits above the
  // quoted chain — was outside the window. Their mobile never reached the
  // contact list, however many times they sent it.
  it("finds the sender's signature above a quoted chain longer than the budget", async () => {
    const storage = fakeStorage({ [AMIT]: [{ date: 1_770_000_000, raw_body: topPostedReply() }] });
    h.primary = storage;
    h.runtimes = [['acct-a', { storage }]];

    await scan();

    expect(classified(storage)).toContainEqual(
      expect.objectContaining({ email: AMIT, direct: AMIT_MOBILE }),
    );
  });
});

describe('mining across accounts', () => {
  // Regression: after the contact directory was unified, the contact list is
  // every account's and the mail is one account's. Mining only the storage the
  // scan was started from left every contact who writes to the user's OTHER
  // address looking like a contact with no signature.
  it('mines mail that only exists in another account', async () => {
    const scanning = fakeStorage(); // the active account has none of their mail
    const other = fakeStorage({ [AMIT]: [{ date: 1_770_000_000, raw_body: `<p>Hi</p>${SIGNATURE}` }] });
    h.primary = scanning;
    h.runtimes = [['acct-a', { storage: scanning }], ['acct-b', { storage: other }]];

    await scan();

    expect(other.getRecentInboundEmailsForContact).toHaveBeenCalledWith(AMIT, expect.any(Number));
    expect(classified(scanning)).toContainEqual(
      expect.objectContaining({ email: AMIT, direct: AMIT_MOBILE }),
    );
  });

  // Transient vs permanent: one account's database being momentarily
  // unreadable must not cost the contact the number the OTHER account can
  // still see. Reading nothing and writing null would clear a good number.
  it('survives one account failing to read', async () => {
    const broken = fakeStorage();
    broken.getRecentInboundEmailsForContact = vi.fn(
      async (_email: string): Promise<Array<{ date: number; raw_body: string }>> => {
        throw new Error('db is locked');
      },
    );
    const healthy = fakeStorage({ [AMIT]: [{ date: 1_770_000_000, raw_body: `<p>Hi</p>${SIGNATURE}` }] });
    h.primary = broken;
    h.runtimes = [['acct-a', { storage: broken }], ['acct-b', { storage: healthy }]];

    await scan();

    expect(classified(broken)).toContainEqual(
      expect.objectContaining({ email: AMIT, direct: AMIT_MOBILE }),
    );
  });

  // The watermark that drives the incremental skip is stored ONCE in the shared
  // directory, so it has to be the newest mail across ALL accounts. Taking one
  // account's would park it behind another account's newer mail and that
  // person's signature would never be re-read.
  it('records the newest mail across every account as the watermark', async () => {
    const older = fakeStorage({ [AMIT]: [{ date: 1_700_000_000, raw_body: `<p>Hi</p>${SIGNATURE}` }] });
    const newer = fakeStorage({ [AMIT]: [{ date: 1_770_000_000, raw_body: `<p>Hi</p>${SIGNATURE}` }] });
    h.primary = older;
    h.runtimes = [['acct-a', { storage: older }], ['acct-b', { storage: newer }]];

    await scan();

    expect(older.setPhoneMiningState).toHaveBeenCalledWith(AMIT, 1_770_000_000, expect.anything());
  });

  // Pre-multi-account installs have no registered runtimes at all. The scan
  // must still mine its own storage rather than finding no sources and
  // silently clearing everyone's numbers.
  it('falls back to the scanning account when no runtimes are registered', async () => {
    const storage = fakeStorage({ [AMIT]: [{ date: 1_770_000_000, raw_body: `<p>Hi</p>${SIGNATURE}` }] });
    h.primary = storage;
    h.runtimes = [];

    await scan();

    expect(classified(storage)).toContainEqual(
      expect.objectContaining({ email: AMIT, direct: AMIT_MOBILE }),
    );
  });
});

// What the scan counts, and how, is the storage's (contact-counts.test.ts in
// storage-node, and contact-upkeep.test.ts here for the handler on real
// databases). These say WHICH mailboxes it counts.
describe('scanning every account', () => {
  // Regression: the contact directory is shared but `emails` is not. The scan
  // walked only the account it was started from, so everyone who writes to the
  // user's OTHER address was missing from a list that is meant to be one list —
  // and only appeared if the user happened to switch accounts and scan again.
  it('counts every connected account, each from its own mail', async () => {
    const first = fakeStorage({}, 3);
    const second = fakeStorage({}, 4);
    h.primary = first;
    h.runtimes = [['acct-a', { storage: first }], ['acct-b', { storage: second }]];

    const result = await scan();

    for (const storage of [first, second]) {
      expect(storage.recountContacts).toHaveBeenCalledExactlyOnceWith({ create: true, formerKeys: [] });
    }
    expect(result.data.emailsScanned).toBe(7);
  });

  // Transient vs permanent: one account's DB being momentarily unreadable (a
  // lock mid-sync) must not abort the scan and cost every OTHER account its
  // contacts.
  it('finishes the other accounts when one mailbox fails to read', async () => {
    const broken = fakeStorage();
    broken.recountContacts.mockRejectedValue(new Error('db is locked'));
    const healthy = fakeStorage({}, 4);
    h.primary = broken;
    h.runtimes = [['acct-a', { storage: broken }], ['acct-b', { storage: healthy }]];

    const result = await scan();

    expect(result).toMatchObject({ success: true, data: { emailsScanned: 4 } });
  });

  // Pre-multi-account installs register no runtimes at all; the scan must still
  // read its own mailbox rather than finding no mailboxes and reading nothing.
  it('falls back to the scanning account when no runtimes are registered', async () => {
    const storage = fakeStorage({}, 2);
    h.primary = storage;
    h.runtimes = [];

    expect((await scan()).data.emailsScanned).toBe(2);
  });

  // Breaks: an unreadable account list stops the user's scan, or is taken as
  // "that old id belongs to nobody" and its counts are folded away.
  it('scans without folding earlier ids when the accounts cannot be read', async () => {
    const storage = fakeStorage({}, 2);
    h.primary = storage;
    h.runtimes = [['acct-a--host', { storage }]];
    h.formerKeys.mockImplementationOnce(() => { throw new Error('locked'); });

    expect((await scan()).success).toBe(true);
    expect(storage.recountContacts).toHaveBeenCalledWith({ create: true, formerKeys: [] });
  });
});
