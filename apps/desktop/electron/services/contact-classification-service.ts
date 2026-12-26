/**
 * Keeping contact categories (customer, vendor, newsletter…) up to date from the
 * mail itself, without an AI provider or a connection to the server.
 *
 * What the mail says about each address is read once, in small pieces, and kept
 * in memory; after that only newly arrived messages are read, and only the
 * people in them classified again. The whole pass runs again when the accounts
 * change, once a day (mail that was moved or deleted no longer counts), and when
 * the user asks for it. Opening Contacts or typing a recipient reads nothing.
 */
import { createLogger, errorDiagnostic, getEventBus, runSteps, yieldToEventLoop } from '@sarvinbox/core';

import { openAccountStorages } from './account-target';
import { readOwnAddresses, resolveAccountEmail } from './accounts-registry';
import { startContactUpkeep, stopContactUpkeep } from './contact-upkeep';
import { notifyContactsUpdated } from './contacts-updated';
import { repairOwnContactNames } from './own-contact-names';

const logger = createLogger('contact-classification');

/** Wait for a burst of mail to end; the contacts of new mail exist by then. */
const ARRIVAL_DELAY_MS = 30_000;
const FULL_PASS_MS = 24 * 60 * 60_000;
/** New messages read before other work gets a turn. */
const ARRIVALS_PER_STEP = 50;

type Evidence = Map<string, Record<string, boolean>>;
/** What a pass needs of one account's agent repository. */
interface EvidenceStore {
  contactEvidenceSteps(own: readonly string[], evidence: Evidence): Generator<void, void>;
  addContactEvidence(ids: readonly string[], own: readonly string[], evidence: Evidence): Set<string>;
  classifyContactSteps(own: readonly string[], evidence: Evidence, only?: Iterable<string>): Generator<void, number>;
}

/** What all mail says, read whole at `at` and added to since; null until read, or after a failed read. */
let known: { scope: string; at: number; evidence: Evidence } | null = null;
/** Ids of messages that arrived since the last refresh. */
const arrived = new Set<string>();
/** One pass at a time: the last one queued. */
let work: Promise<unknown> = Promise.resolve();
let eventUnsubscribers: Array<() => void> = [];
let eventRefreshTimer: ReturnType<typeof setTimeout> | null = null;

/** One refresh per arrival burst, even while Contacts is closed, and one soon after start. */
export function startContactClassificationRefresh(): void {
  if (eventUnsubscribers.length) return;
  startContactUpkeep();
  const schedule = () => {
    if (eventRefreshTimer) return;
    eventRefreshTimer = setTimeout(() => {
      eventRefreshTimer = null;
      void queue(refreshAfterArrivals);
    }, ARRIVAL_DELAY_MS);
    eventRefreshTimer.unref?.();
  };
  const arrival = (event: { email?: { id?: string }; emailId?: string }) => {
    const id = event?.email?.id ?? event?.emailId;
    if (id) arrived.add(id);
    schedule();
  };
  const bus = getEventBus();
  eventUnsubscribers = [bus.on('email:synced' as any, arrival as any), bus.on('email:body-ready' as any, arrival as any)];
  schedule();
}

export function stopContactClassificationRefresh(): void {
  for (const unsubscribe of eventUnsubscribers) unsubscribe();
  eventUnsubscribers = [];
  stopContactUpkeep();
  if (eventRefreshTimer) clearTimeout(eventRefreshTimer);
  eventRefreshTimer = null;
  // Mail that arrives while nothing listens would be missed.
  known = null;
  arrived.clear();
}

/**
 * The shared directory must recognise every connected business identity, the
 * addresses the user sends as included: mail written as one is the user's own.
 * THROWS when the accounts or those addresses cannot be read: an identity left
 * out would turn that company's colleagues into strangers.
 */
export function contactClassificationIdentities(fallback?: string): string[] {
  const identities = readOwnAddresses();
  for (const { storage } of openAccountStorages()) {
    try {
      const email = resolveAccountEmail(storage);
      if (email) identities.add(email.trim().toLowerCase());
    } catch { /* one unavailable identity must not abort another account's scan */ }
  }
  // The caller's profile is only a fallback when no account identity exists.
  if (!identities.size && fallback) identities.add(fallback);
  return [...identities].sort();
}

/**
 * Put the user's own name on the contacts of their own addresses: cheap, and
 * what makes a changed Full Name show the next time Contacts is opened.
 */
export function refreshOwnContactNames(): void {
  if (repairOwnContactNames(openAccountStorages().map(({ storage }) => storage)) > 0) notifyContactsUpdated();
}

/**
 * Read all mail again and classify every contact from it, in small pieces.
 * Returns how many categories changed. Waits for a pass that is running. A pass
 * that failed is 0 too, unless `rejects`: for the user who asked for it and is
 * told how it ended.
 */
export function refreshContactClassifications(fallback?: string, { rejects = false } = {}): Promise<number> {
  return queue(() => refreshAll(fallback), rejects);
}

function queue(pass: () => Promise<number>, rejects = false): Promise<number> {
  const asked = work.then(pass);
  const settled = asked.catch((error) => {
    // The one who asked logs what they are given.
    if (!rejects) logger.warn('Could not refresh contact categories:', errorDiagnostic(error));
    return 0;
  });
  work = settled;
  return rejects ? asked : settled;
}

/** Every open account, and what the evidence of a pass over them stands for. */
function currentScope(fallback?: string) {
  const accounts = openAccountStorages().map(({ accountId, storage }) => ({
    accountId, agent: (): EvidenceStore => (storage as any).getRepositories().agent,
  }));
  const own = contactClassificationIdentities(fallback);
  return { accounts, own, scope: JSON.stringify([own, accounts.map(({ accountId }) => accountId).sort()]) };
}

async function refreshAll(fallback?: string): Promise<number> {
  // Before the evidence, which can fail on its own: the two are unrelated.
  refreshOwnContactNames();
  const { accounts, own, scope } = currentScope(fallback);
  const evidence: Evidence = new Map();
  known = null;
  // Mail from here on is either read below or, once more, as an arrival.
  arrived.clear();
  const at = Date.now();
  // Read every account BEFORE committing to the shared directory. Otherwise a
  // mailbox with no mail for this contact can erase another account's evidence.
  for (const { agent } of accounts) await runSteps(agent().contactEvidenceSteps(own, evidence));
  // It stays complete only while arrivals are listened for.
  known = eventUnsubscribers.length ? { scope, at, evidence } : null;
  return classify(accounts, own, evidence);
}

async function refreshAfterArrivals(): Promise<number> {
  const { accounts, own, scope } = currentScope();
  if (!known || known.scope !== scope || Date.now() - known.at >= FULL_PASS_MS) return refreshAll();
  refreshOwnContactNames();
  const { evidence } = known;
  const ids = [...arrived];
  arrived.clear();
  const people = new Set<string>();
  try {
    for (const { agent } of accounts) {
      for (let i = 0; i < ids.length; i += ARRIVALS_PER_STEP) {
        for (const person of agent().addContactEvidence(ids.slice(i, i + ARRIVALS_PER_STEP), own, evidence)) people.add(person);
        await yieldToEventLoop();
      }
    }
  } catch (error) {
    known = null; // these messages are now missing from it, so the next refresh reads everything
    throw error;
  }
  return people.size ? classify(accounts, own, evidence, people) : 0;
}

async function classify(
  accounts: ReturnType<typeof currentScope>['accounts'], own: readonly string[], evidence: Evidence, only?: ReadonlySet<string>,
): Promise<number> {
  let changed = 0;
  let failure: { error: unknown } | null = null;
  for (const { agent } of accounts) {
    try {
      changed += await runSteps(agent().classifyContactSteps(own, evidence, only));
    } catch (error) {
      failure = { error };
      logger.warn('Could not refresh contact relationships:', errorDiagnostic(error));
    }
  }
  // "Nothing changed" is only true of a pass that could write.
  if (failure && changed === 0) throw failure.error;
  if (changed > 0) notifyContactsUpdated();
  return changed;
}
