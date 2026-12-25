import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { buildThreads } from '../../../../src/utils/thread-utils';
import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';

/**
 * Priority order over rows as the database really returns them. What the window
 * reads as "waiting for a score" depends on what the pipeline stamps and on how
 * a row becomes a record, which hand-written records only restate.
 *
 * What breaks if this file fails: an answered conversation, read mail or mail
 * scored 0 stands above an unread important email for a day.
 */

let dir: string;
let account: TestAccount;
const now = Math.floor(Date.now() / 1000);

beforeAll(async () => {
  // Priority order, chosen by the user ("Sort by" writes the version with it).
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => (key === 'sarvinbox-agent-config-version' ? '4' : JSON.stringify({ enabled: true, autoPrioritize: true })),
  });
  dir = mkdtempSync(join(tmpdir(), 'priority-order-'));
  account = await openTestAccount(dir, 'work');
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await account.close();
  rmSync(dir, { recursive: true, force: true });
});

it('puts only mail that still waits for its score above the scored mail', async () => {
  const { storage, add } = account;
  const agent = storage.getRepositories().agent;
  await add('important', { id: 'important', date: now - 3600 });
  agent.markAgentDone('important', { priorityScore: 95, priorityTier: 'high' });
  await add('answered', { id: 'question', date: now - 7200, tags: '|INBOX|read|' });
  agent.markAgentDone('question', { priorityScore: 20, priorityTier: 'low' });
  await add('answered', { id: 'my-reply', folderId: 'f-sent', date: now - 60, tags: '|Sent|read|', fromAddress: 'me@x.example' });
  await add('zero', { id: 'zero', date: now - 50 });
  agent.markAgentDone('zero', { priorityScore: 0, priorityTier: 'low' });
  await add('skipped', { id: 'skipped', date: now - 40 });
  agent.markAgentGaveUp('skipped', {});
  await add('read-early', { id: 'read-early', date: now - 30, tags: '|INBOX|read|' });
  await add('just-arrived', { id: 'just-arrived', date: now - 7000 });

  const rows = await storage.getAllEmails({ limit: 50, offset: 0 });
  expect(rows).toHaveLength(7);
  // Then by score, and newest first where the score is the same.
  expect(buildThreads(rows).map((thread) => thread.threadId))
    .toEqual(['just-arrived', 'important', 'answered', 'read-early', 'skipped', 'zero']);
});
