// Contact categories kept up to date without reading the whole mailbox each time.
import { getEventBus } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Signals = Record<string, boolean>;
type Evidence = Map<string, Signals>;
interface FakeAccount {
  /** What the whole mailbox says, two people per step. */
  says: Evidence;
  /** What single messages say, by id. */
  messages: Map<string, [string, Signals]>;
  /** Calls, in order: a full read, a read of some ids, a classification (of whom). */
  calls: Array<{ read: 'all' } | { read: string[] } | { classify: string[] | 'all'; evidence: Evidence }>;
  own: string[][];
  changes: number;
  fail: { read?: boolean; arrivals?: boolean; classify?: boolean };
}

const h = vi.hoisted(() => ({
  storages: [] as Array<{ accountId: string; storage: object }>,
  registry: [] as Array<{ email: string }>,
  registryError: false,
  identities: new Map<object, string>(),
  identityError: false,
  notify: vi.fn(),
  repair: vi.fn((_storages: readonly object[]) => 0),
}));
vi.mock('../../../../electron/shared', () => ({
  getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: h.notify } }),
}));
vi.mock('../../../../electron/services/account-target', () => ({ openAccountStorages: () => h.storages }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readOwnAddresses: () => {
    if (h.registryError) throw new Error('registry locked');
    return new Set(h.registry.map(({ email }) => email));
  },
  resolveAccountEmail: (storage: object) => {
    if (h.identityError) throw new Error('Identity lookup failed');
    return h.identities.get(storage) ?? '';
  },
}));
vi.mock('../../../../electron/services/own-contact-names', () => ({ repairOwnContactNames: h.repair }));

import {
  contactClassificationIdentities, refreshContactClassifications, refreshOwnContactNames,
  startContactClassificationRefresh, stopContactClassificationRefresh,
} from '../../../../electron/services/contact-classification-service';
import { settle } from '../../../helpers/contact-directory';

const DAY = 24 * 60 * 60_000;
const BURST = 30_000;

const add = (evidence: Evidence, person: string, signals: Signals) => {
  const known = evidence.get(person) ?? {};
  for (const [signal, present] of Object.entries(signals)) known[signal] ||= present;
  evidence.set(person, known);
};

const account = (id: string, email: string, changes = 1): FakeAccount => {
  const fake: FakeAccount = { says: new Map(), messages: new Map(), calls: [], own: [], changes, fail: {} };
  const agent = {
    *contactEvidenceSteps(own: string[], evidence: Evidence) {
      fake.own.push(own);
      fake.calls.push({ read: 'all' });
      for (const [person, signals] of fake.says) { add(evidence, person, signals); yield; }
      if (fake.fail.read) throw new Error('Locked mailbox');
    },
    addContactEvidence(ids: string[], _own: string[], evidence: Evidence) {
      if (fake.fail.arrivals) throw new Error('Locked mailbox');
      fake.calls.push({ read: ids });
      const people = new Set<string>();
      for (const message of ids) {
        const said = fake.messages.get(message);
        if (said) { add(evidence, ...said); people.add(said[0]); }
      }
      return people;
    },
    *classifyContactSteps(own: string[], evidence: Evidence, only?: Set<string>) {
      fake.own.push(own);
      fake.calls.push({ classify: only ? [...only] : 'all', evidence: structuredClone(evidence) });
      yield;
      if (fake.fail.classify) throw new Error('Unavailable database');
      return fake.changes;
    },
  };
  const storage = { getRepositories: () => ({ agent }) };
  h.storages.push({ accountId: id, storage });
  h.identities.set(storage, email);
  return fake;
};
const full = (fake: FakeAccount) => fake.calls.filter((call) => 'read' in call && call.read === 'all').length;
const arrive = (type: 'email:synced' | 'email:body-ready', id: string) =>
  getEventBus().emit((type === 'email:synced' ? { type, isNew: true, email: { id } } : { type, emailId: id }) as any);
/** Move the clock, then let a pass that pauses between its pieces finish. */
const pass = async (ms: number) => { vi.advanceTimersByTime(ms); await settle(40); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); // the pauses are real
  vi.setSystemTime(10_000);
  h.storages = [];
  h.registry = [];
  h.registryError = false;
  h.identities.clear();
  h.identityError = false;
  h.notify.mockClear();
  h.repair.mockReset().mockReturnValue(0);
});
afterEach(() => {
  stopContactClassificationRefresh();
  vi.useRealTimers();
});
/** A pass the user asked for, run to its end. */
const refresh = (fallback?: string) => refreshContactClassifications(fallback);

describe('a whole pass', () => {
  it('passes all owned identities to every open account and sums its changed contacts', async () => {
    const accounts = [account('a', 'me@one.example', 2), account('b', 'me@two.example', 3)];
    h.registry = [{ email: 'alias@three.example' }];
    expect(await refresh('stale@wrong.example')).toBe(5);
    for (const { own } of accounts) {
      expect(own).toEqual(Array(2).fill(['alias@three.example', 'me@one.example', 'me@two.example']));
    }
  });

  it('uses the profile only when no connected identity exists', () => {
    expect(contactClassificationIdentities('profile@one.example')).toEqual(['profile@one.example']);
    h.registry.push({ email: 'connected@two.example' });
    expect(contactClassificationIdentities('profile@one.example')).toEqual(['connected@two.example']);
  });

  it('keeps other accounts working when one repository fails', async () => {
    account('a', 'me@one.example').fail.classify = true;
    account('b', 'me@two.example', 4);
    expect(await refresh()).toBe(4);
  });

  it('keeps classification available when an account identity cannot be resolved', async () => {
    const one = account('a', 'me@one.example');
    h.registry = [{ email: 'registered@one.example' }];
    h.identityError = true;
    expect(await refresh()).toBe(1);
    expect(one.own[0]).toEqual(['registered@one.example']);
  });

  it('combines evidence from every mailbox before writing the shared contact classification', async () => {
    const [first, second] = [account('a', 'me@one.example'), account('b', 'me@two.example')];
    first.says.set('person@client.example', { vendor: true, customer: false });
    second.says.set('person@client.example', { vendor: false, customer: true });
    await refresh();
    const everything = new Map([['person@client.example', { vendor: true, customer: true }]]);
    for (const { calls } of [first, second]) expect(calls).toEqual([{ read: 'all' }, { classify: 'all', evidence: everything }]);
  });

  it('does not erase shared relationship data when one mailbox evidence read fails', async () => {
    const [first, second] = [account('a', 'me@one.example'), account('b', 'me@two.example')];
    second.fail.read = true;
    expect(await refresh()).toBe(0);
    expect(first.calls).toEqual([{ read: 'all' }]);
  });

  // Breaks: the accounts could not be read, so every colleague is reset to
  // "Unclassified" because no company looks like the user's own.
  it('changes nothing while the accounts cannot be read', async () => {
    const one = account('a', 'me@one.example');
    h.registryError = true;
    expect(await refresh()).toBe(0);
    expect(one.calls).toEqual([]);
  });

  // Breaks: Review categories answers "All categories are up to date" for a review that could not read or write.
  it('tells the one who asked that it failed, and goes on with the next pass', async () => {
    const [first, second] = [account('a', 'me@one.example'), account('b', 'me@two.example')];
    second.fail.read = true;
    await expect(refreshContactClassifications(undefined, { rejects: true })).rejects.toThrow();
    second.fail.read = false; first.fail.classify = true; second.fail.classify = true;
    await expect(refreshContactClassifications(undefined, { rejects: true })).rejects.toThrow();
    expect(await refresh()).toBe(0);
    // One account that could write is enough: they share the contacts.
    second.fail.classify = false;
    expect(await refreshContactClassifications(undefined, { rejects: true })).toBe(1);
  });

  // Breaks: a large mailbox freezes the app while it is read; or two passes at
  // once mix their evidence.
  it('gives other work a turn between its pieces, and never overlaps another pass', async () => {
    const one = account('a', 'me@one.example');
    for (let i = 0; i < 5; i += 1) one.says.set(`p${i}@client.example`, { vendor: true });
    const order: string[] = [];
    const done = Promise.all(['first', 'second'].map((name) => refresh().then(() => order.push(name))));
    await settle(2);
    order.push('other work');
    expect(one.calls).toEqual([{ read: 'all' }]);
    await done;
    expect(order).toEqual(['other work', 'first', 'second']);
    expect(one.calls.map((call) => Object.keys(call)[0])).toEqual(['read', 'classify', 'read', 'classify']);
  });

  it('notifies Contacts once for changed labels and never for unchanged refreshes', async () => {
    const one = account('a', 'me@one.example');
    account('b', 'me@two.example', 0);
    expect(await refresh()).toBe(1);
    expect(h.notify).toHaveBeenCalledExactlyOnceWith('contacts:updated');
    one.changes = 0;
    expect(await refresh()).toBe(0);
    expect(h.notify).toHaveBeenCalledTimes(1);
  });
});

describe('new mail', () => {
  /** Started, and its first whole pass done. */
  const running = async (...accounts: FakeAccount[]) => {
    startContactClassificationRefresh();
    startContactClassificationRefresh();
    await pass(BURST);
    for (const { calls } of accounts) calls.length = 0;
    h.notify.mockClear();
    h.repair.mockClear();
  };

  // Breaks: contacts of a mailbox that gets no mail are never categorised now
  // that opening Contacts no longer does it.
  it('is not needed for the first pass after start', async () => {
    const one = account('a', 'me@one.example');
    startContactClassificationRefresh();
    expect(one.calls).toEqual([]);
    await pass(BURST);
    expect(full(one)).toBe(1);
  });

  // Breaks: every arriving message has the whole mailbox read again, which
  // froze the app for a moment every 30 seconds all day (live note 2).
  it('has only the people in it read and classified, once per burst, in every account', async () => {
    const [first, second] = [account('a', 'me@one.example'), account('b', 'me@two.example', 0)];
    first.says.set('old@client.example', { vendor: true });
    first.says.set('ana@client.example', { vendor: true });
    first.messages.set('m1', ['ana@client.example', { customer: true }]);
    second.messages.set('m2', ['ben@client.example', { prospect: true }]);
    await running(first, second);

    for (let i = 0; i < 100; i += 1) arrive('email:synced', i % 2 ? 'm1' : 'm2');
    arrive('email:body-ready', 'm1');
    await pass(BURST - 1);
    expect(first.calls).toEqual([]);
    await pass(2);

    const evidence = new Map<string, Signals>([
      ['old@client.example', { vendor: true }],
      ['ana@client.example', { vendor: true, customer: true }], // what older mail said still counts
      ['ben@client.example', { prospect: true }],
    ]);
    const classified = { classify: ['ana@client.example', 'ben@client.example'], evidence };
    expect(first.calls).toEqual([{ read: ['m2', 'm1'] }, classified]);
    expect(second.calls).toEqual([{ read: ['m2', 'm1'] }, classified]);
    expect(h.notify).toHaveBeenCalledExactlyOnceWith('contacts:updated');

    // The burst is done with; mail that names nobody classifies nobody.
    arrive('email:body-ready', 'unknown');
    await pass(BURST + 1);
    expect(first.calls.slice(2)).toEqual([{ read: ['unknown'] }]);
  });

  // Breaks: a first sync of thousands of messages is read in one go.
  it('is read a few messages at a time', async () => {
    const one = account('a', 'me@one.example');
    await running(one);
    for (let i = 0; i < 120; i += 1) arrive('email:synced', `m${i}`);
    await pass(BURST + 1);
    expect(one.calls.map((call) => ('read' in call ? call.read.length : 0))).toEqual([50, 50, 20]);
  });

  // Breaks: an added account's mail never counts, and a mail moved to Trash
  // counts for ever.
  it('has everything read again when the accounts changed, or after a day', async () => {
    const one = account('a', 'me@one.example');
    await running(one);
    h.registry.push({ email: 'me@two.example' });
    arrive('email:synced', 'm1');
    await pass(BURST + 1);
    expect(full(one)).toBe(1);

    const two = account('b', 'me@two.example'); // the same identities, one more open mailbox
    arrive('email:synced', 'm2');
    await pass(BURST + 1);
    expect([full(one), full(two)]).toEqual([2, 1]);

    await pass(DAY - 2 * BURST);
    arrive('email:synced', 'm3');
    await pass(BURST + 1);
    expect(full(one)).toBe(2);
    await pass(BURST);
    arrive('email:synced', 'm4');
    await pass(BURST + 1);
    expect(full(one)).toBe(3);
  });

  // Breaks: messages that arrived while a database was busy never count.
  it('has everything read again after a failed read', async () => {
    const one = account('a', 'me@one.example');
    await running(one);
    one.fail.arrivals = true;
    arrive('email:synced', 'm1');
    await pass(BURST + 1);
    expect(one.calls).toEqual([]);
    one.fail.arrivals = false;
    arrive('email:synced', 'm2');
    await pass(BURST + 1);
    expect(full(one)).toBe(1);
  });

  // Breaks: mail that arrives while the accounts are unreadable is forgotten.
  it('waits for the next burst while the accounts cannot be read', async () => {
    const one = account('a', 'me@one.example');
    await running(one);
    h.registryError = true;
    arrive('email:synced', 'm1');
    await pass(BURST + 1);
    h.registryError = false;
    arrive('email:synced', 'm2');
    await pass(BURST + 1);
    expect(one.calls).toEqual([{ read: ['m1', 'm2'] }]);
  });

  it('cleans up listeners and a pending burst timer when the pipeline stops', async () => {
    const one = account('a', 'me@one.example');
    startContactClassificationRefresh();
    arrive('email:synced', 'm1');
    stopContactClassificationRefresh();
    await pass(BURST);
    arrive('email:synced', 'm2');
    await pass(BURST);
    expect(one.calls).toEqual([]);
    // Mail came in between, so a new start reads everything.
    await running();
    expect(full(one)).toBe(1);
  });
});

describe('the user\'s own names', () => {
  // Breaks: a wrong own name stays, because the other half of the refresh
  // failed, or the corrected one is not shown.
  it('are corrected on each refresh, and Contacts is told only when one changed', async () => {
    const one = account('a', 'me@one.example', 0);
    await refresh();
    expect(h.repair).toHaveBeenCalledExactlyOnceWith([h.storages[0].storage]);
    expect(h.notify).not.toHaveBeenCalled();

    h.repair.mockReturnValue(1);
    one.fail.read = true;
    expect(await refresh()).toBe(0);
    expect(h.notify).toHaveBeenCalledExactlyOnceWith('contacts:updated');
    refreshOwnContactNames();
    expect(h.notify).toHaveBeenCalledTimes(2);
  });
});
