import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { MAX_MESSAGE_BYTES } from '@sarvinbox/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Agent (AI Assist) config mirror. The bug it fixes is "AI Assist is off after a
 * restart", so what matters is: the persisted `enabled` survives, a corrupt blob
 * degrades to OFF instead of throwing at boot, saves MERGE rather than replace,
 * and a persistence failure never breaks the live update.
 */

const h = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false },
}));

vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));

vi.mock('@sarvinbox/core', async (importOriginal) => ({
  ...(await import('../../../helpers/core-log-helpers')),
  // The real bounded stringify: what it refuses is what this store must not write.
  stringifyBounded: (await importOriginal<typeof import('@sarvinbox/core')>()).stringifyBounded,
  MAX_MESSAGE_BYTES: (await importOriginal<typeof import('@sarvinbox/core')>()).MAX_MESSAGE_BYTES,
  createLogger: () => ({
    info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {},
  }),
}));

type Store = typeof import('../../../../electron/services/agent-config-store');
type FakeDb = typeof import('../../../../electron/services/__testing__/fake-core-db');

const BLOB_KEY = 'agent-config';
const LEGACY = 'agent-config.json';

/** Fresh module (the config is cached at module scope) + its fake core DB. */
const setup = async (): Promise<{ store: Store; db: FakeDb['state'] }> => {
  vi.resetModules();
  const fake = await import('../../../../electron/services/__testing__/fake-core-db');
  fake.resetFakeCoreDb();
  const store = await import('../../../../electron/services/agent-config-store');
  return { store, db: fake.state };
};

const blobOf = (db: FakeDb['state']): Record<string, unknown> =>
  JSON.parse(db.blobs.get(BLOB_KEY)!.toString('utf8'));

beforeAll(() => { h.userData = mkdtempSync(join(tmpdir(), 'sarvinbox-agentcfg-')); });

beforeEach(() => {
  rmSync(h.userData, { recursive: true, force: true });
  mkdirSync(h.userData, { recursive: true });
});

afterAll(() => { rmSync(h.userData, { recursive: true, force: true }); });

describe('the web search key', () => {
  // Breaks: the key the user moved to protected storage stays readable in main's copy of
  // the settings, or comes back into it with the next setting they change.
  it('is dropped from the copy an older version wrote, and never stored again', async () => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from(JSON.stringify({ enabled: true, searchWebEnabled: true, tavilyApiKey: 'tvly-old' })));
    expect(store.loadAgentConfig()).toEqual({ enabled: true, searchWebEnabled: true });
    // What the window sends at every launch: nothing changed, yet the old copy is rewritten.
    store.saveAgentConfig({ enabled: true, searchWebEnabled: true, tavilyApiKey: 'tvly-old' });
    expect(blobOf(db)).toEqual({ enabled: true, searchWebEnabled: true });
    store.saveAgentConfig({ testMode: true, tavilyApiKey: 'tvly-new' });
    expect(blobOf(db)).toEqual({ enabled: true, searchWebEnabled: true, testMode: true });
  });
});

// What breaks if this block fails: switching Auto-send on answers the mail of the past weeks
// in the user's name, or it never answers anything because its start moves with every save.
describe('since when answers go out by themselves', () => {
  const SENDING = { enabled: true, draftReplies: true, autoReply: true };
  const at = (seconds: number) => vi.setSystemTime(seconds * 1000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); at(1000); });
  afterEach(() => { vi.useRealTimers(); });

  // Breaks: the settings the window sends at every launch, or another setting, count as
  // switching it on again, and mail that came while the app was closed gets no answer.
  it('is the moment it was switched on, and stays that over other saves and a restart', async () => {
    const { store, db } = await setup();
    store.saveAgentConfig({ ...SENDING, autoReply: false });
    expect(store.autoSendSince()).toBeNull();
    at(2000);
    store.saveAgentConfig({ autoReply: true });
    expect(store.autoSendSince()).toBe(2000);
    at(3000);
    store.saveAgentConfig(SENDING);
    store.saveAgentConfig({ testMode: true });
    expect(store.autoSendSince()).toBe(2000);
    expect(blobOf(db)).toMatchObject({ autoReply: true, autoSendSince: 2000 });
    vi.resetModules();
    const next = await import('../../../../electron/services/agent-config-store');
    expect(next.autoSendSince()).toBe(2000);
  });

  // Breaks: mail that came while AI Assist, Draft replies or Auto-send was off is answered
  // the moment it is switched on again.
  it.each(['enabled', 'draftReplies', 'autoReply'])('begins again after %s was off', async (key) => {
    const { store, db } = await setup();
    store.saveAgentConfig(SENDING);
    at(5000);
    store.saveAgentConfig({ [key]: false });
    expect(store.autoSendSince()).toBeNull();
    expect(blobOf(db)).not.toHaveProperty('autoSendSince');
    at(6000);
    store.saveAgentConfig({ [key]: true });
    expect(store.autoSendSince()).toBe(6000);
  });

  // Breaks: after the update, which finds Auto-send on and no moment noted, old mail is
  // answered; or a clock that was set back keeps Auto-send off for good.
  it.each([['no moment at all', {}], ['one that is not a time', { autoSendSince: 'x' }]])('counts from now when the stored settings have %s', async (_what, stamp) => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from(JSON.stringify({ ...SENDING, ...stamp }), 'utf8'));
    expect(store.autoSendSince()).toBe(1000);
    at(4000);
    store.saveAgentConfig(SENDING); // the window's push at launch writes it down
    expect(blobOf(db)).toMatchObject({ autoSendSince: 1000 });
  });

  it('takes a moment that lies ahead for a clock set back, and counts from the next save', async () => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from(JSON.stringify({ ...SENDING, autoSendSince: 9000 }), 'utf8'));
    store.saveAgentConfig({ testMode: true });
    expect(store.autoSendSince()).toBe(1000);
  });

  // Breaks: anything in the window could date it back and have old mail answered.
  it('is never taken from the window', async () => {
    const { store } = await setup();
    store.saveAgentConfig({ ...SENDING, autoSendSince: 1 });
    expect(store.autoSendSince()).toBe(1000);
  });

  // Breaks: while the settings cannot be read the moment is unknown, and old mail is answered.
  it('counts from what the window said while the store cannot be read', async () => {
    const { store, db } = await setup();
    db.fail.add('blob-read');
    expect(store.autoSendSince()).toBeNull();
    store.saveAgentConfig(SENDING);
    at(2000);
    store.saveAgentConfig(SENDING);
    expect(store.autoSendSince()).toBe(1000);
  });
});

describe('loadAgentConfig', () => {
  it('defaults to an empty config (AI Assist OFF) on a fresh install', async () => {
    const { store } = await setup();
    expect(store.loadAgentConfig()).toEqual({});
  });

  it('reads the persisted config back', async () => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from(JSON.stringify({ enabled: true, autoRead: false }), 'utf8'));
    expect(store.loadAgentConfig()).toEqual({ enabled: true, autoRead: false });
  });

  it('caches for the process lifetime', async () => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from(JSON.stringify({ enabled: true }), 'utf8'));
    expect(store.loadAgentConfig().enabled).toBe(true);
    db.blobs.set(BLOB_KEY, Buffer.from(JSON.stringify({ enabled: false }), 'utf8'));
    expect(store.loadAgentConfig().enabled).toBe(true); // cached
  });

  it('degrades a CORRUPT blob to OFF instead of throwing at boot', async () => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from('{not json', 'utf8'));
    expect(store.loadAgentConfig()).toEqual({});
  });

  // Breaks: valid JSON that is not an object is returned AS the config. `null`
  // then throws on `.enabled` in main.ts's boot path; an array or string slips
  // through as a config with no switch in it.
  it.each(['null', '[]', '"on"', '42', 'true'])('degrades a non-object blob (%s) to OFF', async (text) => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from(text, 'utf8'));
    expect(store.loadAgentConfig()).toEqual({});
  });

  // Breaks: a save after an unreadable read must still leave a readable config.
  it('overwrites an unreadable blob with a readable one on the next save', async () => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from('null', 'utf8'));
    store.saveAgentConfig({ enabled: false });
    expect(blobOf(db)).toEqual({ enabled: false });
  });
});

describe('a store that cannot be READ is not an empty one', () => {
  // Breaks: a locked core DB at launch reads as "no settings" and stays that way for
  // the whole session, or (worse) the next save replaces the settings it never saw.
  it('counts as AI Assist off, is asked again, and is never overwritten', async () => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from(JSON.stringify({ enabled: true, maxAutoActionsPerHour: 7 }), 'utf8'));
    db.fail.add('blob-read');
    expect(store.isBackgroundAIAllowed()).toBe(false);
    store.saveAgentConfig({ searchWebEnabled: true });
    expect(blobOf(db)).toEqual({ enabled: true, maxAutoActionsPerHour: 7 });

    db.fail.delete('blob-read');
    expect(store.isBackgroundAIAllowed()).toBe(true);
    store.saveAgentConfig({});
    expect(blobOf(db)).toEqual({ enabled: true, maxAutoActionsPerHour: 7, searchWebEnabled: true });
  });

  // Breaks: the user switches AI Assist off while the store is locked, and the old
  // stored "on" takes over again the moment the store can be read.
  it('keeps what the window said meanwhile, over what is stored', async () => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from(JSON.stringify({ enabled: true }), 'utf8'));
    db.fail.add('blob-read');
    store.saveAgentConfig({ enabled: false });
    expect(store.isBackgroundAIAllowed()).toBe(false);
    db.fail.delete('blob-read');
    expect(store.isBackgroundAIAllowed()).toBe(false);
    store.saveAgentConfig({ enabled: false });
    expect(blobOf(db)).toEqual({ enabled: false });
  });
});

describe('isBackgroundAIAllowed: the one switch', () => {
  // Breaks: a stored value that is not a real `true` (missing, the text "true") lets
  // background AI read the user's mail.
  it.each([
    [undefined, false], [{}, false], [{ enabled: false }, false], [{ enabled: 'true' }, false], [{ enabled: 1 }, false], [{ enabled: true }, true],
  ])('%j -> %s', async (config, allowed) => {
    const { store, db } = await setup();
    if (config) db.blobs.set(BLOB_KEY, Buffer.from(JSON.stringify(config), 'utf8'));
    expect(store.isBackgroundAIAllowed()).toBe(allowed);
  });
});

describe('automatic mark-as-read is switched off once for everybody', () => {
  // Breaks: main acts on its own copy at launch, before the window has spoken, and
  // the old default "on" marks unopened mail as read once more.
  it('reads an old stored "on" as off, at every launch until the window has saved', async () => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from(JSON.stringify({ enabled: true, autoRead: true }), 'utf8'));
    expect(store.loadAgentConfig()).toEqual({ enabled: true, autoRead: false });
  });

  // Breaks: the user turns it on themselves and it is off again after a restart.
  it('keeps an "on" the user chose afterwards', async () => {
    const { store, db } = await setup();
    store.saveAgentConfig({ enabled: true, autoRead: true });
    const stored = db.blobs.get(BLOB_KEY)!;
    const next = await setup();
    next.db.blobs.set(BLOB_KEY, stored);
    expect(next.store.loadAgentConfig().autoRead).toBe(true);
  });

  // Breaks: the same for an install that still has the old JSON file.
  it('applies to a legacy file too', async () => {
    writeFileSync(join(h.userData, LEGACY), JSON.stringify({ enabled: true, autoRead: true }));
    const { store, db } = await setup();
    expect(store.loadAgentConfig()).toEqual({ enabled: true, autoRead: false });
    expect(blobOf(db)).toEqual({ enabled: true, autoRead: false });
  });
});

describe('legacy agent-config.json migration', () => {
  // Breaks: a failed write renames the only copy of the settings away.
  it('keeps the file when the core DB cannot be written, and still uses it', async () => {
    writeFileSync(join(h.userData, LEGACY), JSON.stringify({ enabled: true }));
    const { store, db } = await setup();
    db.failBlobWrite = true;
    expect(store.loadAgentConfig()).toEqual({ enabled: true });
    expect(existsSync(join(h.userData, LEGACY))).toBe(true);
    db.failBlobWrite = false;
    store.saveAgentConfig({ enabled: true });
    expect(blobOf(db)).toEqual({ enabled: true });
  });

  it('seeds the blob FIRST and then renames the file aside', async () => {
    writeFileSync(join(h.userData, LEGACY), JSON.stringify({ enabled: true }));
    const { store, db } = await setup();
    expect(store.loadAgentConfig()).toEqual({ enabled: true });
    expect(blobOf(db)).toEqual({ enabled: true });
    expect(existsSync(join(h.userData, LEGACY))).toBe(false);
    expect(existsSync(join(h.userData, `${LEGACY}.premigrated`))).toBe(true);
  });

  it('defaults to OFF for a malformed legacy file', async () => {
    writeFileSync(join(h.userData, LEGACY), 'not json');
    const { store, db } = await setup();
    expect(store.loadAgentConfig()).toEqual({});
    expect(db.blobs.has(BLOB_KEY)).toBe(false);
  });

  // Breaks: a `null` legacy file is migrated into the blob, and every later
  // launch then reads `null` as the config and throws at boot.
  it('does not migrate a non-object legacy file', async () => {
    writeFileSync(join(h.userData, LEGACY), 'null');
    const { store, db } = await setup();
    expect(store.loadAgentConfig()).toEqual({});
    expect(db.blobs.has(BLOB_KEY)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'still migrates when the rename fails (blob already written)',
    async () => {
      writeFileSync(join(h.userData, LEGACY), JSON.stringify({ enabled: true }));
      chmodSync(h.userData, 0o500);
      try {
        const { store, db } = await setup();
        expect(store.loadAgentConfig()).toEqual({ enabled: true });
        expect(db.blobs.has(BLOB_KEY)).toBe(true);
      } finally {
        chmodSync(h.userData, 0o700);
      }
    },
  );
});

describe('saveAgentConfig', () => {
  it('MERGES the patch into the stored config', async () => {
    const { store, db } = await setup();
    store.saveAgentConfig({ enabled: true, maxAutoActionsPerHour: 10 });
    store.saveAgentConfig({ enabled: false });
    expect(blobOf(db)).toEqual({ enabled: false, maxAutoActionsPerHour: 10 });
    expect(store.loadAgentConfig()).toEqual({ enabled: false, maxAutoActionsPerHour: 10 });
  });

  it('merges on top of a config loaded from disk', async () => {
    const { store, db } = await setup();
    db.blobs.set(BLOB_KEY, Buffer.from(JSON.stringify({ enabled: true, autoRead: true }), 'utf8'));
    store.saveAgentConfig({ autoRead: false });
    expect(blobOf(db)).toEqual({ enabled: true, autoRead: false });
  });

  // Breaks: a renderer-sent value (agent:setConfig takes any object) large enough
  // to end the app when stringified is stringified — uncatchably, in Electron 44 —
  // or replaces the saved settings.
  it('refuses a config too large to be settings, without stringifying it, and keeps the saved one', async () => {
    const { store, db } = await setup();
    store.saveAgentConfig({ enabled: true });
    const stringify = vi.spyOn(JSON, 'stringify');

    expect(() => store.saveAgentConfig({ notes: 'n'.repeat(MAX_MESSAGE_BYTES + 1) })).not.toThrow();

    expect(stringify).not.toHaveBeenCalled();
    stringify.mockRestore();
    expect(blobOf(db)).toEqual({ enabled: true });
    expect(store.loadAgentConfig()).toEqual({ enabled: true });
  });

  // Breaks: the window sends its settings at every launch, reconnect and visit to the
  // settings page, and each time the database is written for nothing.
  it('writes nothing when nothing changed, lists included', async () => {
    const { store, db } = await setup();
    store.saveAgentConfig({ enabled: true, neverAutoReplyTo: ['a@x.test', 'b.test'] });
    const written = db.blobs.get(BLOB_KEY);
    store.saveAgentConfig({ enabled: true, neverAutoReplyTo: ['a@x.test', 'b.test'] });
    expect(db.blobs.get(BLOB_KEY)).toBe(written);
    store.saveAgentConfig({ neverAutoReplyTo: ['a@x.test'] });
    expect(blobOf(db)).toEqual({ enabled: true, neverAutoReplyTo: ['a@x.test'] });
  });

  // Breaks: a write that failed is taken as done, and the choice is gone at the next launch.
  it('writes again after a failed write, even when nothing changed since', async () => {
    const { store, db } = await setup();
    db.failBlobWrite = true;
    store.saveAgentConfig({ enabled: true });
    db.failBlobWrite = false;
    store.saveAgentConfig({ enabled: true });
    expect(blobOf(db)).toEqual({ enabled: true });
  });

  // Breaks: "the window is still starting" is stored as a setting, and the next launch
  // waits for ever for a window that already said it was ready.
  it('never stores that the window is still starting', async () => {
    const { store, db } = await setup();
    store.saveAgentConfig({ enabled: true, assistReady: true });
    store.saveAgentConfig({ assistReady: false });
    expect(blobOf(db)).toEqual({ enabled: true });
    expect(store.loadAgentConfig()).toEqual({ enabled: true });
  });

  it('never throws when persistence fails — the live update still applies', async () => {
    const { store, db } = await setup();
    db.failBlobWrite = true;
    expect(() => store.saveAgentConfig({ enabled: true })).not.toThrow();
    // The in-memory cache still carries the user's change.
    expect(store.loadAgentConfig().enabled).toBe(true);
    expect(db.blobs.has(BLOB_KEY)).toBe(false);
  });
});
