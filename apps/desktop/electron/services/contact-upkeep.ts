/**
 * Keeping stored contacts right.
 *
 * Fixing how contacts are written repairs nothing that is already on disk: a
 * name stored wrongly stays wrong. Most corrections here run ONCE per account.
 * The recount runs once a day, and as soon as mail has left the mailbox, because
 * a count kept by adding cannot notice what is gone. Each run is recorded in the
 * core DB only after it finished, so one that was cut off (the app was closed, a
 * database was busy) starts again at the next chance. Every step states totals
 * or re-reads mail, so running twice does no harm.
 *
 * It waits until startup is over, handles one account at a time, and pauses
 * between pieces. Accounts opened later in the session are picked up by the
 * periodic check.
 */
import { accountLogLabel, createLogger, errorDiagnostic } from '@sarvinbox/core';

import { ACCOUNT_RUN_MARKS, DAY_MS, markRan, ranWithin } from './account-run-marks';
import { openAccountStorages } from './account-target';
import { readRegistryAccounts } from './accounts-registry';
import { repairContactFacts } from './contact-facts-repair';
import { notifyContactsUpdated } from './contacts-updated';
import { readMeta } from './core-db';

const logger = createLogger('contact-upkeep');

const FIRST_RUN_DELAY_MS = 90_000;
const RECHECK_MS = 10 * 60_000;

type AccountStorage = ReturnType<typeof openAccountStorages>[number]['storage'];

/** One correction, under its mark. */
interface ContactRepair {
  mark: string;
  /** Whether it is due although it has run before. A correction without this runs once. */
  again?(storage: AccountStorage, key: string): boolean;
  /** False while something this correction waits for has not happened yet. */
  ready?(storage: AccountStorage): boolean;
  /** Returns how many contacts changed. Throws when it could not finish. */
  run(accountId: string, storage: AccountStorage): Promise<number>;
}

/**
 * Ids this mailbox was filed under before its current one: an account id from
 * before ids carried the server's name. Never an id some account still uses.
 * THROWS when the registry cannot be read, because what it returns is folded
 * away.
 */
export function formerAccountKeys(accountId: string): string[] {
  const cut = accountId.lastIndexOf('--');
  if (cut <= 0) return [];
  const former = accountId.slice(0, cut);
  return readRegistryAccounts().some((account) => account.id === former) ? [] : [former];
}

/**
 * Whether this account's stored headers were read again from the raw messages.
 * Until then the names in its mail are still the damaged ones, so without that
 * repair nothing is ready. THROWS when the database cannot be read.
 */
const headersAreRepaired = (storage: AccountStorage): boolean => storage.isHeaderRepairDone();

const REPAIRS: readonly ContactRepair[] = [
  {
    // Counts that were added twice by an older version, and mail that is gone.
    mark: ACCOUNT_RUN_MARKS.contactRecount,
    again: (storage, key) => storage.hasMailLeftCounts() || !ranWithin(key, DAY_MS),
    run: async (accountId, storage) =>
      (await storage.recountContacts({ formerKeys: formerAccountKeys(accountId) })).changed,
  },
  {
    // Senders like "Shop News <news@shop.test>", stored as "shop.test".
    mark: ACCOUNT_RUN_MARKS.contactServiceNames,
    run: (_accountId, storage) => storage.correctContactNames('service'),
  },
  {
    // Names whose dashes, accents and emoji a mail server cut to one byte.
    mark: ACCOUNT_RUN_MARKS.contactDamagedNames,
    ready: headersAreRepaired,
    run: (_accountId, storage) => storage.correctContactNames('damaged'),
  },
];

/**
 * Company, title and phone facts filed under the wrong person or read wrongly:
 * once for the shared directory, and once more when the rules learn something
 * (v2: free-mail senders, signatures in plain text mail).
 */
const FACTS_REPAIR_KEY = 'contact-facts:v2';

let running: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

/** Run every correction that is still due, for every open account. One run at a time. */
export function runContactUpkeep(): Promise<void> {
  running ??= runDueRepairs().finally(() => { running = null; });
  return running;
}

async function runDueRepairs(): Promise<void> {
  const open = openAccountStorages();
  let changed = await repairFactsOnce(open);
  for (const { accountId, storage } of open) {
    if (!accountId) continue; // the slot has no owner yet; it does at the next check
    for (const repair of REPAIRS) {
      const key = repair.mark + accountId;
      try {
        // Read loudly: "could not read" is not "never ran".
        const ranBefore = !!readMeta(key);
        if ((ranBefore && !repair.again?.(storage, key)) || repair.ready?.(storage) === false) continue;
        const corrected = await repair.run(accountId, storage);
        markRan(key);
        // Repeated, it mostly has nothing to say.
        if (corrected > 0 || !ranBefore) logger.info(`[Contacts] ${repair.mark.slice(0, -1)} for ${accountLogLabel(accountId)}: ${corrected} contacts corrected`);
        changed += corrected;
      } catch (error) {
        logger.warn(`[Contacts] ${repair.mark.slice(0, -1)} for ${accountLogLabel(accountId)} did not finish; it will run again:`, errorDiagnostic(error));
      }
    }
  }
  changed += await forgetRemovedAccounts(open);
  if (changed > 0) notifyContactsUpdated();
}

/**
 * Take what a removed account contributed off everybody's numbers. Also covers
 * accounts removed before this existed, and an id an account no longer has.
 *
 * It waits until every configured account was recounted at least once: that is
 * what folds numbers filed under an account's earlier id into its present one.
 */
async function forgetRemovedAccounts(open: ReturnType<typeof openAccountStorages>): Promise<number> {
  try {
    // Loud, and never on an empty list: unreadable accounts are not removed ones.
    const accounts = readRegistryAccounts().map(({ id }) => id);
    if (open.length === 0 || accounts.length === 0) return 0;
    if (!accounts.every((id) => readMeta(ACCOUNT_RUN_MARKS.contactRecount + id))) return 0;
    // An account being added is open before it is on the list.
    const present = [...accounts, ...open.flatMap(({ accountId }) => accountId ?? [])];
    return await open[0].storage.keepContactCountsOf(present);
  } catch (error) {
    logger.warn('[Contacts] The counts of removed accounts stay for now:', errorDiagnostic(error));
    return 0;
  }
}

/**
 * The directory is one for all accounts, and a person's own signature may only
 * ever have been sent to one of them, so this waits until every account is open.
 */
async function repairFactsOnce(open: ReturnType<typeof openAccountStorages>): Promise<number> {
  try {
    if (readMeta(FACTS_REPAIR_KEY)) return 0;
    const ids = new Set(open.map(({ accountId }) => accountId));
    const accounts = readRegistryAccounts();
    if (accounts.length === 0 || !accounts.every(({ id }) => ids.has(id))) return 0;
    const corrected = await repairContactFacts(open.map(({ storage }) => storage));
    markRan(FACTS_REPAIR_KEY);
    logger.info(`[Contacts] ${FACTS_REPAIR_KEY}: ${corrected} contacts corrected`);
    return corrected;
  } catch (error) {
    logger.warn(`[Contacts] ${FACTS_REPAIR_KEY} did not finish; it will run again:`, errorDiagnostic(error));
    return 0;
  }
}

/** Start checking for due corrections. A second call does nothing. */
export function startContactUpkeep(): void {
  if (timer) return;
  const check = (delay: number) => {
    timer = setTimeout(() => {
      void runContactUpkeep().finally(() => { if (timer) check(RECHECK_MS); });
    }, delay);
    timer.unref?.();
  };
  check(FIRST_RUN_DELAY_MS);
}

export function stopContactUpkeep(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}
