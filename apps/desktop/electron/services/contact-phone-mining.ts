/**
 * Phone numbers (and link targets) out of the signatures contacts write.
 *
 * Whose number it is cannot be told from one person's mail: a company line is in
 * many signatures, a direct one in a single signature. So numbers are weighed
 * across everybody of a domain, here and nowhere else. The user's Scan reads
 * everybody; after a review only the reviewed contacts are read, and their
 * colleagues speak with what was found in their mail before.
 */
import {
  classifyDomainPhones, classifyDomainUrls, companyDomainsOf, createLogger, htmlMiningWindow, mineAttributedPhones, mineContactSignals,
  phoneDomainOf, withoutInsideNumbers, type ContactRecord, type SenderPhones, type SenderUrls,
} from '@sarvinbox/core';

import { getAllAccountRuntimes, type requireStorage } from '../shared';

import { isHtmlBody, MAX_CONVERT_CHARS, readOwnSignatures, signatureContextOf, signatureText, type SignedMailRow } from './contact-signature';

const logger = createLogger('contact-phone-mining');

type Storage = ReturnType<typeof requireStorage>;

export interface PhoneMiningResult {
  /** Contacts that have a number or a profile link after this run. */
  classified: number;
  /** Contacts that got a number they did not have. */
  numbersAdded: number;
}

// Cap the per-email body length fed to signal extraction (see usage below).
const MAX_MINE_BODY_CHARS = 64 * 1024;
// Give up on a contact only once we have FOUND something. Signatures repeat, so
// four hits is plenty and the rest is wasted work — but a contact that has
// yielded nothing yet is precisely the one worth reading further into, so the
// budget only applies after success. The hard ceiling exists solely to bound a
// pathological sender (thousands of mails, no signature anywhere).
const ENOUGH_SIGNATURE_HITS = 4;
const MAX_CONVERSIONS_AFTER_HIT = 25;
const HARD_CONVERSION_CEILING = 120;
// Hand the event loop back this often. better-sqlite3 and html-to-text are both
// synchronous, so without this the whole scan runs as one uninterruptible block
// and every IPC reply — i.e. the entire UI — waits for it.
// Yield after EVERY contact, and again partway through one contact's own
// conversion loop. A signature-less sender reads up to HARD_CONVERSION_CEILING
// emails, so yielding only every 5 contacts could still block ~300ms at a
// stretch — long enough to show the spinner. Slices are cheap; long ones aren't.
const YIELD_EVERY_CONTACTS = 1;
const YIELD_EVERY_CONVERSIONS = 20;
// How much of a contact's inbound mail mining looks at. Sampled generously (not
// just the last few): a high-volume sender's own signature may sit in older mail
// while the recent ones are content-heavy. Applied per account AND to the merged
// result, so connecting a second account widens what is searched without
// multiplying what is converted.
const RECENT_MAIL_PER_CONTACT = 120;

/**
 * Somewhere a contact's mail can be read from. The contact DIRECTORY is shared
 * by every account, but `emails` is not — a person who writes to two of the
 * user's addresses is one row here and two mailboxes' worth of mail, and their
 * signature may only ever have been sent to one of them.
 */
type MailSource = {
  getRecentInboundEmailsForContact: (email: string, limit?: number) => Promise<unknown[]>;
  getNewestEmailDateBySender?: () => Map<string, number>;
  countInboundTexts?: (email: string) => { mails: number; texts: number };
};

/**
 * Every mailbox whose mail can be mined, newest-first per source.
 *
 * Before the directory was unified, a scan's contacts and a scan's mail came
 * from the same database and reading one account was self-consistent. Now the
 * contact list is everyone's and the mail is one account's: mining only the
 * active account leaves every contact who writes to a different address of the
 * user's looking like a contact with no signature at all. Falls back to the
 * caller's own storage when no runtimes are registered (the pre-multi-account
 * default slot), which is exactly the old behaviour.
 */
export function mailSourcesFor(storage: Storage): MailSource[] {
  const runtimes = getAllAccountRuntimes();
  const sources = runtimes.map(([, rt]) => rt.storage as unknown as MailSource).filter(Boolean);
  return sources.length > 0 ? sources : [storage as unknown as MailSource];
}

/**
 * Newest inbound mail per sender across every mailbox, taking the MAX.
 *
 * This is the watermark the incremental skip compares against, and the numbers
 * it guards are stored once in the shared directory. Reading it from one
 * account would park the watermark at that account's newest mail while another
 * account holds newer mail from the same person — whose signature would then
 * never be re-read.
 */
function newestBySenderAcross(sources: MailSource[]): Map<string, number> {
  const merged = new Map<string, number>();
  for (const source of sources) {
    let one: Map<string, number>;
    try {
      one = source.getNewestEmailDateBySender?.() ?? new Map();
    } catch {
      continue; // no fast path for this account — its contacts are simply re-mined
    }
    for (const [email, newest] of one) {
      if ((merged.get(email) ?? 0) < newest) merged.set(email, newest);
    }
  }
  return merged;
}

type Phones = SenderPhones['phones'];

/**
 * What one contact's mail said, as it is kept for the next run (`phones_mined`):
 * the numbers in their own signature by number, those in a signature they quoted
 * as "<author> <number>", and under {@link SEEN} how much mail there was, where
 * not all of it had its text. Whoever looks a number up in it finds only their own.
 */
interface Evidence { own: Phones; quoted: Map<string, Phones>; seen?: string }

const SEEN = '#seen ';

function keptEvidence({ own, quoted, seen }: Evidence): Record<string, number> {
  const kept: Record<string, number> = {};
  for (const [phone, { count }] of own) kept[phone] = count;
  for (const [author, phones] of quoted) for (const [phone, { count }] of phones) kept[`${author} ${phone}`] = count;
  if (seen) kept[SEEN + seen] = 1;
  return kept;
}

function storedEvidence(kept: Record<string, number>): Evidence {
  const evidence: Evidence = { own: new Map(), quoted: new Map() };
  for (const [key, count] of Object.entries(kept)) {
    if (key.startsWith(SEEN)) { evidence.seen = key.slice(SEEN.length); continue; }
    const at = key.indexOf(' ');
    const phone = key.slice(at + 1);
    let phones = evidence.own;
    if (at > 0) {
      const author = key.slice(0, at);
      phones = evidence.quoted.get(author) ?? new Map();
      evidence.quoted.set(author, phones);
    }
    phones.set(phone, { display: phone, count });
  }
  return evidence;
}

/** Counts what `phones` holds towards `tally`. */
function addPhones(tally: Phones, phones: Phones): void {
  for (const [phone, { display, count }] of phones) {
    const known = tally.get(phone);
    if (known) known.count += count;
    else tally.set(phone, { display, count });
  }
}

/** How much mail there is from a contact and how much of it has its text, or undefined where a mailbox cannot say. */
function mailSeen(sources: MailSource[], email: string): string | undefined {
  let mails = 0;
  let texts = 0;
  try {
    for (const source of sources) {
      const counted = source.countInboundTexts?.(email);
      if (!counted) return undefined;
      mails += counted.mails;
      texts += counted.texts;
    }
  } catch {
    return undefined; // read again, as if it had changed
  }
  return `${mails}/${texts}`;
}

/** One run at a time: two would weigh the same people while the other is writing them. */
let running: Promise<unknown> = Promise.resolve();

/**
 * Mine phones from the signatures in contacts' own mail, group them by domain,
 * split shared office lines from direct numbers (phone-classifier in core), and
 * write both into each contact. Everybody, or only the contacts in `reviewed`.
 *
 * `storage` owns the contact list and every write (all of it shared, so any
 * account's connection reaches the same rows); the MAIL is read from every
 * account. THROWS when the accounts cannot be read.
 */
export function mineContactPhones(storage: Storage, reviewed?: readonly ContactRecord[]): Promise<PhoneMiningResult> {
  const run = running.then(() => classifyContactPhones(storage, reviewed));
  running = run.catch(() => undefined);
  return run;
}

async function classifyContactPhones(storage: Storage, reviewed?: readonly ContactRecord[]): Promise<PhoneMiningResult> {
  const contacts = reviewed ?? await storage.getContacts({ limit: 20000, offset: 0 });
  const mailSources = mailSourcesFor(storage);
  // Throws when the accounts cannot be read: without them the user's own quoted
  // signature is indistinguishable from the contact's.
  const own = readOwnSignatures();
  const senders: SenderPhones[] = [];
  const urlSenders: SenderUrls[] = [];
  const linkedinByEmail = new Map<string, string>();
  // Contacts whose mail we actually examined this run. A contact that mined to
  // ZERO phones must still be written back — otherwise a stale value (a number
  // that a previous, buggier pass wrongly attributed to them) survives every
  // future scan, because they never enter `classified` and nothing clears them.
  const minedEmails = new Set<string>();
  // author -> phones seen in blocks they wrote but someone else forwarded.
  // A signature quoted inside a contact's mail belongs to the author named in the
  // quote header, not to that contact, and it is real evidence for the author:
  // without it, someone who is quoted more often than they send loses their own
  // number to whoever quoted them.
  const quotedEvidence = new Map<string, Phones>();
  const creditQuoted = ({ quoted }: Evidence): void => {
    for (const [author, phones] of quoted) {
      let tally = quotedEvidence.get(author);
      if (!tally) { tally = new Map(); quotedEvidence.set(author, tally); }
      addPhones(tally, phones);
    }
  };

  // INCREMENTAL: what mining already saw, and how fresh each contact's mail is.
  // Re-reading every contact's mail on every scan is the bulk of the cost and
  // rediscovers numbers that have not changed. Their stored numbers are still
  // fed to the classifier, so the domain-wide switchboard test is unaffected.
  const priorState = storage.getPhoneMiningState?.();
  const newestBySender = newestBySenderAcross(mailSources);
  let skipped = 0;
  let scanned = 0;
  for (const c of contacts) {
    if (!c.email) continue;
    // Yield periodically so the UI stays responsive for the whole scan.
    if (++scanned % YIELD_EVERY_CONTACTS === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    // NB: getRecentInboundEmailsForContact returns RAW rows (snake_case
    // clean_body/raw_body), not camelCase EmailRecords — read both to be safe.
    // Sample generously (not just the last few): a high-volume sender's own
    // signature may sit in older mail while recent ones are content-heavy (e.g.
    // a recruiter's latest emails are candidate lists). A recurring signature
    // number then out-counts one-off content numbers.
    // Nothing newer than last time? Reuse the stored numbers and skip the read.
    const key0 = c.email.toLowerCase();
    const kept = priorState?.get(key0);
    const prior = kept && storedEvidence(kept.phones);
    const newest = newestBySender.get(key0) ?? 0;
    const reuse = (): void => {
      if (!prior) return;
      if (prior.own.size > 0) senders.push({ email: key0, domain: phoneDomainOf(key0), phones: prior.own });
      creditQuoted(prior);
    };
    const nothingNewer = newest > 0 && newest <= (kept?.through ?? 0);
    const seen = nothingNewer && !prior?.seen ? undefined : mailSeen(mailSources, key0);
    // Where a text was missing, reading the others again finds what it found before, until one has come.
    if (prior && nothingNewer && prior.seen === seen) {
      if (!prior.seen || prior.own.size > 0) minedEmails.add(key0);
      reuse();
      skipped += 1;
      continue;
    }

    // Newest first ACROSS accounts, not newest-first within each: the
    // conversion budget below is spent in order, so an unmerged concatenation
    // would spend it all on the first account and never reach the mailbox the
    // signature actually arrived in.
    // Whether every message was there to be read. A mailbox that did not answer,
    // or a text that is not downloaded yet, may hold the signature.
    let readAll = true;
    const perSource = await Promise.all(
      mailSources.map((source) => source
        .getRecentInboundEmailsForContact(c.email, RECENT_MAIL_PER_CONTACT)
        .catch(() => { readAll = false; return [] as unknown[]; })),
    );
    const answered = readAll;
    const emails = (perSource.flat() as Array<{
      date?: number | null;
      clean_body?: string | null; raw_body?: string | null; cleanBody?: string | null; rawBody?: string | null;
      content_type?: string | null; contentType?: string | null;
      body_empty?: number | null; pgp_status?: string | null;
    }>)
      .sort((a, b) => (b.date ?? 0) - (a.date ?? 0))
      .slice(0, RECENT_MAIL_PER_CONTACT);
    if (!emails.length) {
      // No mail, or none that can be read now, takes nothing back that it said before.
      reuse();
      continue;
    }
    let converted = 0;
    let signatureHits = 0;
    // A plain loop, not .map(): conversion is synchronous CPU work and the event
    // loop has to be handed back partway through a single contact's mail — a
    // sender with no signature reads up to HARD_CONVERSION_CEILING emails.
    const bodies: string[] = [];
    for (const e of emails) {
      if (converted > 0 && converted % YIELD_EVERY_CONVERSIONS === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const clean = e.clean_body ?? e.cleanBody ?? '';
      const raw = e.raw_body ?? e.rawBody ?? '';
      // Read, and known to have no text (a photo, a bare invitation) or none we may see.
      if (!clean && !raw && !e.body_empty && e.pgp_status !== 'encrypted') readAll = false;

      // MINE THE RAW BODY, NOT THE CLEAN ONE. `clean_body` is stored with the
      // signature deliberately REMOVED (parser/content-cleaner.ts strips from
      // the sign-off down), so searching it for signatures is self-defeating —
      // we only ever succeeded on the malformed html-to-text shapes the cleaner
      // also failed to detect. Measured here: raw_body is populated for 100% of
      // rows, and senders with ZERO signatures in clean have several in raw.
      //
      // Raw is usually HTML, and mining it directly scrapes numeric junk out of
      // attributes (one sender yielded 7 bogus numbers), so signatureText
      // converts it first, both ends of it rather than the tail: a reply is
      // top-posted, and a tail-only window kept the last signature of the
      // quoted chain, which belongs to somebody else.
      const mail: SignedMailRow = { raw_body: raw, content_type: e.content_type ?? e.contentType };
      let fromRaw = '';
      const budgetLeft = signatureHits === 0
        ? converted < HARD_CONVERSION_CEILING
        : (signatureHits < ENOUGH_SIGNATURE_HITS && converted < MAX_CONVERSIONS_AFTER_HIT);
      if (raw && budgetLeft) {
        try {
          if (isHtmlBody(mail)) converted += 1;
          fromRaw = signatureText(mail) ?? '';
          if (/^\s*--\s*$/m.test(fromRaw)) signatureHits += 1;
        } catch {
          fromRaw = ''; // fall through to clean_body
        }
      }
      const body = fromRaw.length > 50 ? fromRaw : (clean || htmlMiningWindow(raw, MAX_CONVERT_CHARS));
      bodies.push(body.length > MAX_MINE_BODY_CHARS ? body.slice(0, MAX_MINE_BODY_CHARS) : body);
    }
    // Single extraction pass over the bodies: mineContactSignals runs
    // extractSignals ONCE per body and returns both phones and LinkedIn (the
    // old minePhones + mineLinkedIn pair parsed every body twice). The /in/
    // URL in someone's own signature is theirs (vs a /company/ page, ignored).
    const { phones: read, scores, linkedin, twitter, websites, socials } = mineContactSignals(bodies, c.email,
      signatureContextOf(emails as SignedMailRow[], c.displayName || c.name, own));
    const key = c.email.toLowerCase();
    const attributed = mineAttributedPhones(bodies, c.email, { ownDomains: own.domains });
    attributed.delete(key); // own writing, counted above
    // Nothing found in half of the mail is no answer: what was found before stays.
    const phones = !readAll && read.size === 0 && prior ? prior.own : read;
    const evidence: Evidence = { own: phones, quoted: !readAll && attributed.size === 0 && prior ? prior.quoted : attributed };
    if (readAll || phones.size > 0) minedEmails.add(key);
    creditQuoted(evidence);
    try {
      // The mark says "nothing to read again": all of it was read, or all that has a
      // text. Without it the next run reads this contact again. What was found is
      // kept either way.
      if (!readAll && answered) evidence.seen = seen;
      storage.setPhoneMiningState?.(key, readAll || evidence.seen ? newest || Math.floor(Date.now() / 1000) : null, keptEvidence(evidence));
    } catch { /* watermark is an optimisation; never fail a scan over it */ }
    if (linkedin.personal) linkedinByEmail.set(key, linkedin.personal);
    if (phones.size > 0) senders.push({ email: key, domain: phoneDomainOf(c.email), phones, scores });
    // Whether a link is the company's shows only when everybody was read: a review leaves links to itself.
    if (!reviewed && (twitter.size > 0 || websites.size > 0 || socials.size > 0)) {
      urlSenders.push({ email: key, domain: phoneDomainOf(c.email), twitter, websites, socials });
    }
  }

  // After a review the colleagues were not read again. They speak with what was
  // found in their mail before, or the switchboard would look like a direct line.
  // The user's own colleagues too: their numbers are nobody else's.
  const read = new Set(contacts.map((c) => (c.email ?? '').toLowerCase()));
  const domains = new Set([...read].map(phoneDomainOf));
  const isColleague = (email: string): boolean =>
    domains.has(phoneDomainOf(email)) || companyDomainsOf([email]).some((domain) => own.domains.includes(domain));
  if (reviewed) {
    for (const [email, { phones }] of priorState ?? []) {
      if (read.has(email)) continue;
      const evidence = storedEvidence(phones);
      creditQuoted(evidence);
      if (evidence.own.size > 0 && isColleague(email)) senders.push({ email, domain: phoneDomainOf(email), phones: evidence.own });
    }
  }

  // Fold the quoted evidence into each author's own tally before classifying,
  // so ownership reflects everything we saw of that person's signature — their
  // own mail AND every chain that quoted them.
  const senderOf = new Map(senders.map((sender) => [sender.email, sender]));
  // After a review, somebody whose own mail has no number is weighed with what
  // quotes of them say, but not written: that is for the Scan.
  const onlyQuoted = new Set<string>();
  for (const [author, evidence] of quotedEvidence) {
    if (reviewed && !isColleague(author)) continue;
    const existing = senderOf.get(author);
    if (existing) { addPhones(existing.phones, evidence); continue; }
    senders.push({ email: author, domain: phoneDomainOf(author), phones: evidence });
    if (reviewed && !minedEmails.has(author)) onlyQuoted.add(author);
  }

  logger.info(`[Contacts] Phone mining: ${senders.length} senders (${skipped} reused from a previous scan${reviewed ? `; ${reviewed.length} reviewed` : ''})`);
  const classified = classifyDomainPhones(withoutInsideNumbers(senders, own.domains));
  // Whose numbers can have changed: those just read, and whoever shares one with them.
  const seenNumbers = new Set(senders.filter((s) => minedEmails.has(s.email)).flatMap((s) => [...s.phones.keys()]));
  const concerned = new Set(reviewed
    ? senders.filter((s) => minedEmails.has(s.email) || (!onlyQuoted.has(s.email) && [...s.phones.keys()].some((k) => seenNumbers.has(k)))).map((s) => s.email)
    : classified.keys());
  let updated = 0;
  let numbersAdded = 0;
  const handled = new Set<string>();
  // Apply for every mined contact (not just those we could classify) so a stale
  // comma-joined value from the old enricher gets cleared even when the new
  // classification is empty. Pass the mined LinkedIn alongside (additive).
  let written = 0;
  for (const [email, { officePhone, directPhone }] of classified) {
    if (!concerned.has(email)) continue;
    if (++written % 25 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const linkedin = linkedinByEmail.get(email) ?? null;
    if (await storage.applyPhoneClassification(email, officePhone, directPhone, linkedin)) numbersAdded += 1;
    handled.add(email);
    if (officePhone || directPhone || linkedin) updated += 1;
  }
  // Everything we examined but could not classify: clear the phones explicitly.
  // The classifier owns these fields, so "found nothing" must be recorded as
  // null rather than left at whatever was there before. LinkedIn is additive
  // inside applyPhoneClassification, so a mined profile still lands.
  // Not after a review: that nobody's mail knows a number is for the Scan to say,
  // which reads everybody's. A profile still counts, below.
  let cleared = 0;
  if (reviewed) minedEmails.clear();
  for (const email of minedEmails) {
    if (handled.has(email)) continue;
    if (++cleared % 25 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const linkedin = linkedinByEmail.get(email) ?? null;
    await storage.applyPhoneClassification(email, null, null, linkedin);
    if (linkedin) updated += 1;
  }

  // A profile out of mail that was only half read still counts; its phones were left alone.
  for (const [email, url] of linkedinByEmail) {
    if (!handled.has(email) && !minedEmails.has(email)) await storage.applyLinkedInUrl(email, url);
  }

  // Same org-vs-personal split, generalized to Twitter / website / socials: a
  // URL shared across ≥2 of a domain's senders is the COMPANY's (stored once on
  // the per-domain company record); one unique to a sender is theirs (stored on
  // the contact). LinkedIn already self-distinguishes (/in/ vs /company/) and is
  // handled above, so it's excluded here.
  const { perEmail: urlPerEmail, perDomain: urlPerDomain } = classifyDomainUrls(urlSenders);
  let urlWrites = 0;
  for (const [email, u] of urlPerEmail) {
    if (++urlWrites % 25 === 0) await new Promise((resolve) => setImmediate(resolve));
    if (u.twitter || u.website || u.socials.length) {
      await storage.applyPersonalUrls(email, { twitter: u.twitter, website: u.website, socials: u.socials });
    }
  }
  for (const [domain, u] of urlPerDomain) {
    if (u.twitter || u.website || u.socials.length) {
      await storage.applyCompanyUrls(domain, { twitter: u.twitter, website: u.website, socials: u.socials });
    }
  }
  logger.info(`[Contacts] URL classification: ${urlPerEmail.size} contacts, ${urlPerDomain.size} company domains`);

  return { classified: updated, numbersAdded };
}
