// The page cache of an open mailbox, changed while it is in use.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { SQLiteStorage } from '../../src/sqlite-storage';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(800) });

let dir: string;
let storage: SQLiteStorage;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cache-size-'));
  storage = new SQLiteStorage({ dbPath: join(dir, 'a.db'), sharedContactsPath: join(dir, 'contacts.db'), key: randomBytes(32).toString('hex') });
});
afterEach(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});
const cacheSize = () => (storage as any).db.pragma('cache_size', { simple: true });

// Breaks: the account on screen keeps the small cache, or an account that was
// on screen once keeps the large one; or the size is lost when it is opened again.
it('starts modest, grows, shrinks, and is remembered over a re-open', async () => {
  await storage.initialize();
  expect(cacheSize()).toBe(-8_192);
  storage.setCacheSize(32_768);
  expect(cacheSize()).toBe(-32_768);
  await storage.close();
  storage.setCacheSize(32_768); // closed: nothing to resize, nothing thrown
  await storage.initialize();
  expect(cacheSize()).toBe(-32_768);
  storage.setCacheSize(8_192);
  expect(cacheSize()).toBe(-8_192);
  expect(await storage.getContactsCount()).toBe(0); // still usable
});

it('takes a size asked for before it is opened', async () => {
  storage.setCacheSize(16_384);
  await storage.initialize();
  expect(cacheSize()).toBe(-16_384);
});
