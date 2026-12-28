import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';

/**
 * Header repair — reading the subjects and names of older mail again.
 *
 * What breaks if this file goes red: damaged subjects stay in the list for
 * good, the repair starts over at every launch, a server or a user is kept busy
 * by it, or it is marked done for mail that was never read — and the contact
 * names taken from that mail stay wrong with nothing left to repair them.
 */

interface Row { id: string; uid: number; folderPath: string; subject: string; isNew?: boolean }
type State = { done: true } | { done: false; date: number; id: string; tries: number };

const h = vi.hoisted(() => ({
  registry: [] as Array<{ id: string; imapConfig: { host?: unknown } | null }>,
  registryFails: false,
  accountIds: new Map<unknown, string>(),
  sent: [] as Array<[string, unknown]>,
  focused: false,
  idleSeconds: 0,
}));

vi.mock('electron', () => ({
  BrowserWindow: { getFocusedWindow: () => (h.focused ? {} : null) },
  powerMonitor: { getSystemIdleTime: () => h.idleSeconds },
}));
vi.mock('../../../../electron/shared', () => ({
  getAccountIdForStorage: (storage: unknown) => h.accountIds.get(storage) ?? null,
  sendToWindow: (channel: string, payload: unknown) => { h.sent.push([channel, payload]); return true; },
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => { if (h.registryFails) throw new Error('registry unreadable'); return h.registry; },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
// The real barrel pulls in better-sqlite3; the service needs one constant.
vi.mock('@sarvinbox/storage-node', () => ({ HEADER_REPAIR_START: { done: false, date: Number.MAX_SAFE_INTEGER, id: '', tries: 0 } }));

type Mod = typeof import('../../../../electron/services/header-repair');
type Target = Parameters<Mod['runHeaderRepairStep']>[0][number];

const FIXED = 'Season\u2019s Greetings';
const BROKEN = 'Season\u0019s Greetings';

/**
 * An account: its rows newest first, and a server that knows their real
 * subjects. The storage keeps the contract of the real one (its own tests run
 * the SQL): rows after the position, and rows and position written together.
 */
function account(name: string, rows: Row[], over: { host?: string; damaged?: number } = {}) {
  const state = {
    rows,
    saved: null as State | null,
    gone: new Set<number>(),
    /** The server answers nothing, as the engine does for a failed fetch. */
    down: false,
    msPerMessage: 0,
    fetches: [] as Array<[string, number[]]>,
    storageFails: false,
    onFetch: () => {},
  };
  const storage = {
    getHeaderRepairState: () => { if (state.storageFails) throw new Error('database is locked'); return state.saved; },
    getHeaderRepairEvidence: () => ({ olderMail: rows.some((r) => !r.isNew), damagedSubjects: over.damaged ?? 0 }),
    getHeaderRepairRows: (from: State & { done: false }, before: number, limit: number) => {
      const start = from.id ? rows.findIndex((r) => r.id === from.id) + 1 : 0;
      const page = rows.slice(start, start + limit);
      const next: State = start + limit >= rows.length ? { done: true } : { done: false, date: 1, id: page.at(-1)!.id, tries: 0 };
      return {
        rows: page.filter((r) => !r.isNew || before === Number.MAX_SAFE_INTEGER).map((r) => ({
          id: r.id, uid: r.uid, folderPath: r.folderPath, messageId: `<${name}-${r.uid}@x>`, subject: r.subject, fromAddress: 'a@x.com', fromName: 'A',
          toAddress: null, toNames: null, ccAddress: null, ccNames: null, bccAddress: null, bccNames: null, replyTo: null,
        })),
        next,
      };
    },
    saveHeaderRepair: (repaired: Array<{ id: string; subject: string }>, next: State) => {
      for (const r of repaired) rows.find((row) => row.id === r.id)!.subject = r.subject;
      state.saved = next;
      return repaired.length;
    },
  };
  const engine = {
    fetchHeaderMessages: async (folder: string, uids: number[]) => {
      state.fetches.push([folder, uids]);
      vi.setSystemTime(Date.now() + state.msPerMessage * uids.length);
      state.onFetch();
      if (state.down) return new Map();
      return new Map(uids.filter((uid) => !state.gone.has(uid)).map((uid) => [uid, {
        uid, size: 1, date: new Date(0),
        envelope: { messageId: `<${name}-${uid}@x>`, subject: FIXED, from: [{ name: 'A', address: 'a@x.com' }], to: [], cc: [], bcc: [], replyTo: [], references: [], inReplyTo: null, date: null },
      }]));
    },
  };
  const target = { storage, engine } as unknown as Target;
  h.accountIds.set(storage, name);
  h.registry.push({ id: name, imapConfig: { host: over.host ?? 'imap.sarv.com' } });
  return { state, target };
}

const rows = (count: number, folderPath = 'INBOX', from = 1): Row[] =>
  Array.from({ length: count }, (_, i) => ({ id: `r${from + i}`, uid: from + i, folderPath, subject: BROKEN }));
const fixed = (a: { state: { rows: Row[] } }) => a.state.rows.filter((r) => r.subject === FIXED).length;

let core: typeof import('@sarvinbox/core');
let fakeCoreDb: typeof import('../../../../electron/services/__testing__/fake-core-db');
let svc: Mod;
let logs: CapturedLogs;

/** The next start of the app: module state gone, stored state kept. */
const restart = async (): Promise<void> => {
  vi.resetModules();
  svc = await import('../../../../electron/services/header-repair');
  core = await import('@sarvinbox/core');
  fakeCoreDb = await import('../../../../electron/services/__testing__/fake-core-db');
};

/** Call steps as the backfill loop does, waiting as long as each asks for. */
async function run(targets: Target[], maxSteps = 100): Promise<{ steps: number; waits: number[] }> {
  const waits: number[] = [];
  for (let i = 0; i < maxSteps; i++) {
    const wait = await svc.runHeaderRepairStep(targets, () => false);
    if (wait === null) return { steps: i, waits };
    waits.push(wait);
    vi.setSystemTime(Date.now() + wait);
  }
  return { steps: maxSteps, waits };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-23T10:00:00Z'));
  h.registry = []; h.registryFails = false; h.accountIds.clear(); h.sent = []; h.focused = false; h.idleSeconds = 0;
  await restart();
  fakeCoreDb.resetFakeCoreDb();
  logs = captureLogs(core);
});
afterEach(() => { logs.stop(); vi.useRealTimers(); });

describe('which accounts are repaired', () => {
  it('reads all older mail of a Sarv account again, in steps, and marks it done', async () => {
    const a = account('sarv', rows(45));
    await run([a.target]);
    expect(fixed(a)).toBe(45);
    expect(a.state.saved).toEqual({ done: true });
    expect(a.state.fetches.map(([, uids]) => uids.length)).toEqual([20, 20, 5]);
    // The open list shows the new subjects without a restart.
    expect(h.sent[0]).toEqual(['folders:updated', { accountId: 'sarv', folderPath: 'INBOX' }]);
  });

  // Other servers send whole characters: a second read of a large mailbox
  // would be for nothing. Unless their own mail shows the damage.
  it('asks nothing of another server, unless its mail shows the damage', async () => {
    const plain = account('gmail', rows(5), { host: 'imap.gmail.com', damaged: 2 });
    const damaged = account('own-domain', rows(5), { host: 'mail.example.com', damaged: 3 });
    await run([plain.target, damaged.target]);
    expect(plain.state.fetches).toEqual([]);
    expect(plain.state.saved).toEqual({ done: true });
    expect(fixed(damaged)).toBe(5);
  });

  it('has nothing to do for an account added with this version', async () => {
    const a = account('sarv', rows(3).map((r) => ({ ...r, isNew: true })));
    await expect(svc.runHeaderRepairStep([a.target], () => false)).resolves.toBeNull();
    expect(a.state.fetches).toEqual([]);
    expect(a.state.saved).toEqual({ done: true });
  });

  // "Could not read" is not "no": an account judged while the registry or the
  // core DB cannot be read would be marked done and never repaired.
  it('decides nothing while it cannot be told, and tries again', async () => {
    const a = account('sarv', rows(2));
    h.registryFails = true;
    await expect(svc.runHeaderRepairStep([a.target], () => false)).resolves.toBe(svc.TRY_AGAIN_MS[1]);
    expect(a.state.saved).toBeNull();
    h.registryFails = false;
    fakeCoreDb.state.fail.add('meta-read');
    await restart();
    await svc.runHeaderRepairStep([a.target], () => false);
    fakeCoreDb.state.fail.clear();
    h.registry = [];
    vi.setSystemTime(Date.now() + svc.TRY_AGAIN_MS[1]);
    await svc.runHeaderRepairStep([a.target], () => false);
    expect(a.state.saved).toBeNull();
    h.registry = [{ id: 'sarv', imapConfig: { host: 'imap.sarv.com' } }];
    vi.setSystemTime(Date.now() + svc.TRY_AGAIN_MS[1]);
    await run([a.target]);
    expect(fixed(a)).toBe(2);
  });

  // An account without a readable host is not a Sarv one, and must not stop
  // the others from being looked at.
  it('takes an account with no server name for another server', async () => {
    const a = account('odd', rows(1));
    h.registry = [{ id: 'odd', imapConfig: null }];
    await expect(svc.runHeaderRepairStep([a.target], () => false)).resolves.toBeNull();
    expect(a.state.saved).toEqual({ done: true });
  });
});

describe('since when mail is right', () => {
  // Breaks if the date moves with every start: an account first connected weeks
  // later would have mail of this version read again, or an old one none.
  it('is the first start of this version, kept over restarts', async () => {
    svc.noteHeaderRepairStart();
    const first = fakeCoreDb.state.meta.get('header-repair:since');
    expect(first).toBe(String(Date.parse('2026-12-23T10:00:00Z') / 1000));
    vi.setSystemTime(new Date('2027-01-09T10:00:00Z'));
    await restart();
    svc.noteHeaderRepairStart();
    const a = account('sarv', rows(1));
    const asked = vi.spyOn(a.target.storage, 'getHeaderRepairRows');
    await run([a.target]);
    expect(fakeCoreDb.state.meta.get('header-repair:since')).toBe(first);
    expect(asked.mock.calls[0][1]).toBe(Number(first));
  });

  it('does not stop the start of the app when it cannot be stored', () => {
    fakeCoreDb.state.fail.add('meta-write');
    expect(() => svc.noteHeaderRepairStart()).not.toThrow();
  });
});

describe('stopping and going on', () => {
  // "The repair can be stopped at any point and continues where it stopped."
  it.each([1, 2, 3])('goes on after a quit in step %s, with nothing skipped and nothing done twice over', async (step) => {
    const a = account('sarv', rows(70));
    let calls = 0;
    let quit = false;
    a.state.onFetch = () => { calls += 1; if (calls === step) quit = true; };
    for (let i = 0; i < step; i++) {
      await svc.runHeaderRepairStep([a.target], () => quit);
      vi.setSystemTime(Date.now() + 60_000);
    }
    // Quit while the headers were on the way: nothing is written into a closing database.
    expect(fixed(a)).toBe(20 * (step - 1));
    a.state.onFetch = () => {};
    await restart();
    await run([a.target]);
    expect(fixed(a)).toBe(70);
    expect(a.state.fetches).toHaveLength(5); // four steps, and the one that was cut off
  });
});

describe('politeness', () => {
  it('waits while the user works in the app, and goes on when they pause or look elsewhere', async () => {
    const a = account('sarv', rows(3));
    h.focused = true; h.idleSeconds = 5;
    await expect(svc.runHeaderRepairStep([a.target], () => false)).resolves.toBe(svc.USER_WORKING_MS);
    expect(a.state.fetches).toEqual([]);
    h.idleSeconds = 61;
    await run([a.target]);
    expect(fixed(a)).toBe(3);
  });

  it('rests at least as long as a step took', async () => {
    const a = account('sarv', rows(45));
    a.state.msPerMessage = 1_000;
    const { waits } = await run([a.target]);
    expect(waits).toEqual([20_000, 20_000, 5_000]);
    // Called sooner (another account's backlog keeps the loop busy), it still rests.
    const b = account('b', rows(45));
    await svc.runHeaderRepairStep([b.target], () => false);
    vi.setSystemTime(Date.now() + 500);
    await expect(svc.runHeaderRepairStep([b.target], () => false)).resolves.toBe(1_500);
    expect(b.state.fetches).toHaveLength(1);
  });

  it('leaves a slow server alone for minutes', async () => {
    const a = account('sarv', rows(45));
    a.state.msPerMessage = 4_000;
    await svc.runHeaderRepairStep([a.target], () => false);
    vi.setSystemTime(Date.now() + 80_000);
    const wait = await svc.runHeaderRepairStep([a.target], () => false);
    expect(wait).toBe(svc.SLOW_REST_MS - 80_000);
    expect(a.state.fetches).toHaveLength(1);
  });
});

describe('a server that does not answer', () => {
  // Breaks if an outage passes for "that mail is gone": the repair would run
  // through the whole mailbox, repair nothing, and mark it done.
  it('keeps the position while the server answers nothing, at the start or later', async () => {
    const a = account('sarv', rows(45));
    a.state.down = true;
    await run([a.target], 30);
    expect(a.state.saved).toMatchObject({ done: false, id: '', tries: 0 });
    a.state.down = false;
    await run([a.target], 1);
    expect(fixed(a)).toBe(20);
    a.state.down = true;
    await run([a.target], 30);
    expect(a.state.saved).toMatchObject({ done: false, id: 'r20', tries: 0 });
    a.state.down = false;
    await run([a.target]);
    expect(fixed(a)).toBe(45);
  });

  // Mail of a folder that is gone from the server is asked for again, later and
  // later, and then passed over: one deleted folder must not end the repair.
  it('passes over mail the server no longer has, after three more tries', async () => {
    const all = [...rows(20), ...rows(3, 'Gone', 21), ...rows(4, 'INBOX', 31)];
    const a = account('sarv', all);
    for (const r of all) if (r.folderPath === 'Gone') a.state.gone.add(r.uid);
    const { waits } = await run([a.target]);
    expect(fixed(a)).toBe(24);
    expect(a.state.saved).toEqual({ done: true });
    expect(a.state.fetches.filter(([folder]) => folder === 'Gone')).toHaveLength(4);
    expect(waits.filter((w) => w > 10_000)).toHaveLength(3);
  });

  // A deleted folder with thousands of stored messages is waited for once, not
  // at every step: that would put the rest of the mailbox off for weeks.
  it('waits for the same gone folder only once', async () => {
    const all = [...rows(5), ...rows(50, 'Gone', 6), ...rows(5, 'INBOX', 56)];
    const a = account('sarv', all);
    for (const r of all) if (r.folderPath === 'Gone') a.state.gone.add(r.uid);
    const { waits } = await run([a.target]);
    expect(waits.filter((w) => w > 10_000)).toHaveLength(3);
    expect(fixed(a)).toBe(10);
    expect(a.state.saved).toEqual({ done: true });
  });

  // Breaks if a step of nothing but gone mail looks like an outage for ever:
  // the repair would never get past it, and never be done.
  it('tells mail that is gone from an outage by asking for the newest mail', async () => {
    const all = [...rows(5).map((r) => ({ ...r, isNew: true })), ...rows(30, 'Gone', 6), ...rows(3, 'INBOX', 40)];
    const a = account('sarv', all);
    for (const r of all) if (r.folderPath === 'Gone') a.state.gone.add(r.uid);
    await run([a.target]);
    expect(fixed(a)).toBe(3);
    expect(a.state.saved).toEqual({ done: true });
  });

  // One message deleted among others is a plain answer: no retry for it.
  it('goes on at once past a single deleted message', async () => {
    const a = account('sarv', rows(3));
    a.state.gone.add(2);
    await run([a.target]);
    expect(fixed(a)).toBe(2);
    expect(a.state.fetches).toHaveLength(1);
  });
});

describe('several accounts', () => {
  it('repairs one after the other, and one that fails or is slow does not stop the next', async () => {
    const broken = account('broken', rows(2));
    broken.state.storageFails = true;
    const silent = account('silent', rows(2));
    silent.state.down = true;
    const good = account('good', rows(25));
    await run([broken.target, silent.target, good.target], 6);
    expect(fixed(good)).toBe(25);
    expect(good.state.saved).toEqual({ done: true });
    expect(silent.state.saved).toMatchObject({ done: false });
  });

  // The log ships with bug reports: no address, folder, subject or error text.
  it('writes only account labels and causes', async () => {
    const a = account('acct-owner-example-com--imap', rows(1, 'Clients/Acme'));
    await run([a.target]);
    const b = account('acct-second-example-com--imap', rows(1));
    b.state.storageFails = true;
    await svc.runHeaderRepairStep([b.target], () => false);
    expect(logs.containing('[HeaderRepair]')).toHaveLength(3);
    expect(logs.lines.filter((l) => /owner|second|Acme|Season|locked/.test(l))).toEqual([]);
  });
});
