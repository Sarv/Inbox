/**
 * Take back contact facts that older versions filed under the wrong person, or
 * read wrongly. New mail is already held to these rules (core's attribution.ts,
 * contact-signature.ts); this applies them once to what is stored. No AI is
 * asked, and nothing the user typed is touched.
 */
import {
  companyDomainsOf, extractDeterministicProfile, extractSignals, holdsSender, holdsWords, htmlMiningWindow, htmlToPlainText, normalizePhoneToE164,
  yieldToEventLoop, type DeterministicProfile,
} from '@sarvinbox/core';
import type { SQLiteStorage } from '@sarvinbox/storage-node';

import {
  isHtmlBody, MAX_CONVERT_CHARS, readOwnSignatures, signatureContextOf, signatureText, type OwnSignatures, type SignedMailRow,
} from './contact-signature';

/** How much of a contact's mail is read for a signature: what enrichment itself reads. */
const MAIL_PER_CONTACT = 20;

type StoredContact = ReturnType<SQLiteStorage['getSignatureFacts']>[number];
type SignatureFacts = StoredContact['facts'];
type Fact = keyof SignatureFacts;

/** What a signature without AI fills in, by the fact it is stored as. */
const PROFILE_FACTS = [['designation', 'title'], ['department', 'department'], ['companyName', 'organization'], ['companyAddress', 'companyAddress']] as const satisfies
  ReadonlyArray<readonly [Fact, keyof DeterministicProfile]>;

/**
 * Run it over the shared directory. `mailboxes` must be every account's: a
 * person's own signature may only ever have been sent to one of them. Returns
 * how many contacts changed; THROWS when the accounts or a mailbox cannot be
 * read, having judged nobody on mail it could not see.
 */
export async function repairContactFacts(mailboxes: readonly SQLiteStorage[]): Promise<number> {
  const [directory] = mailboxes;
  if (!directory) return 0;
  const own = readOwnSignatures();
  const nameInMail = (address: string, accepts: (name: string) => boolean): string | null => {
    for (const mailbox of mailboxes) {
      const name = mailbox.nameInMail(address, accepts);
      if (name) return name;
    }
    return null;
  };
  let changed = await directory.repairForeignContactFacts(own.domains, nameInMail);
  directory.readFreeMailPhonesAgain();
  for (const contact of directory.getSignatureFacts()) {
    const right = await rightFactsOf(contact, mailboxes, own);
    if (directory.correctSignatureFacts(contact.id, contact.facts, right, nameInMail)) changed += 1;
  }
  return changed;
}

/**
 * The facts of this contact that their mail shows to be wrong, with what is
 * right instead (null for nothing). A fact is wrong when it stands in a
 * signature that names somebody else, or came from reading a plain text one as
 * a single line. Showing it anywhere else in their mail proves nothing, and nor
 * does not showing it: the message it came from may be gone.
 */
async function rightFactsOf(contact: StoredContact, mailboxes: readonly SQLiteStorage[], own: OwnSignatures): Promise<SignatureFacts> {
  const { facts } = contact;
  // A company address says who the sender works for. Anybody else's signature
  // has to name them, which older versions did not ask for.
  const mustBeNamed = companyDomainsOf([contact.email]).length === 0;
  if (!mustBeNamed && !PROFILE_FACTS.some(([fact]) => facts[fact])) return {};
  const mail = await mailOf(contact.email, mailboxes);
  // A name taken from the signature cannot vouch for that signature; what any
  // of their mail says in From can.
  const names = [...new Set([contact.name === facts.fullName ? null : contact.name, ...mail.map((row) => row.from_name)])].filter(Boolean).join('\n');
  const right: SignatureFacts = {};
  const foreign = new Set<Fact>(); // in a signature that names somebody else
  const signed = new Set<Fact>(); //  in one that is theirs
  const theirs = new Set<Fact>(); //  read from one today
  for (const row of mail) {
    const plain = !isHtmlBody(row);
    if (!plain && !mustBeNamed && Object.keys(right).length === 0) break; // plain text comes first
    await yieldToEventLoop();
    const text = signatureText(row);
    if (!text) continue;
    const signals = extractSignals(text, contact.email, signatureContextOf([row], names, own));
    const read = extractDeterministicProfile(signals, contact.email);
    // Older versions read a plain text signature as one line.
    const asOneLine = plain ? extractDeterministicProfile(extractSignals(joined(row), contact.email), contact.email) : null;
    for (const [fact, field] of PROFILE_FACTS) {
      if (!facts[fact]) continue;
      if (read[field] === facts[fact]) theirs.add(fact);
      else if (asOneLine?.[field] === facts[fact]) right[fact] ??= read[field];
    }
    if (!mustBeNamed) continue;
    const others = signatureOfAnother(text, contact.email, names);
    const othersNumbers = others ? extractSignals(others, contact.email).phones : [];
    for (const fact of Object.keys(facts) as Fact[]) {
      const value = facts[fact] as string;
      if (/phone|whatsapp/i.test(fact)) {
        const number = normalizePhoneToE164(value) ?? value;
        if (othersNumbers.includes(number)) foreign.add(fact);
        if (signals.phones.includes(number)) theirs.add(fact);
      } else {
        if (others && holdsWords(others, shownAs(value))) foreign.add(fact);
        if (signals.signatureBlock && holdsWords(signals.signatureBlock, shownAs(value))) signed.add(fact);
      }
    }
  }
  for (const fact of foreign) if (!(fact in right) && !signed.has(fact)) right[fact] = null;
  for (const fact of theirs) delete right[fact];
  return right;
}

/**
 * What older versions took for the signature of this free-mail contact, when it
 * names somebody else and not them. Nothing they quote is in it, and one that
 * names nobody is nobody else's.
 */
function signatureOfAnother(text: string, address: string, names: string): string | null {
  const signals = extractSignals(text, address);
  const { signatureBlock } = signals;
  if (!signatureBlock || holdsSender(signatureBlock, address, names)) return null;
  return extractDeterministicProfile(signals, address).fullName ? signatureBlock : null;
}

/** What this address wrote, in every mailbox, plain text first. */
async function mailOf(address: string, mailboxes: readonly SQLiteStorage[]): Promise<SignedMailRow[]> {
  const rows: SignedMailRow[] = [];
  for (const mailbox of mailboxes) {
    rows.push(...await mailbox.getRecentInboundEmailsForContact(address, MAIL_PER_CONTACT, true) as unknown as SignedMailRow[]);
  }
  return [...rows.filter((row) => !isHtmlBody(row)), ...rows.filter(isHtmlBody)];
}

/** A plain text body the way older versions converted it: as if it were HTML. */
const joined = (row: SignedMailRow): string => htmlToPlainText(htmlMiningWindow(row.raw_body ?? '', MAX_CONVERT_CHARS), { keepLinkHrefs: true });

/** A value the way a signature writes it: a link is printed without its https://www. more often than not. */
const shownAs = (value: string): string => value.replace(/^https?:\/\/(?:www\.)?/i, '');
