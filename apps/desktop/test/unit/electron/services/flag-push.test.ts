import { getLogLevel, setLogLevel, setLogSink, type EmailRecord } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Carrying a read / starred change to the server (flag-push.ts). What breaks if
 * this file fails: a star set by a workflow or an extension never reaches the
 * server, or a failure stops the changes after it, or app.log quotes the
 * server's reply and the name of the user's folder.
 */

const h = vi.hoisted(() => ({ engine: null as null | Record<string, unknown> }));
vi.mock('../../../../electron/shared', () => ({ getSyncEngineForStorage: () => h.engine }));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { pushFlagToServer } from '../../../../electron/services/flag-push';

const PATH = 'Clients/Sentinel Acme';
const email = { id: 'e1', uid: 7, folderId: 'f1' } as EmailRecord;
const storage = (folder: unknown = { path: PATH }) => ({ getFolder: vi.fn(async () => folder) });

beforeEach(() => { h.engine = { markAsStarred: vi.fn(async () => {}), markAsRead: vi.fn(async () => {}) }; });

describe('pushFlagToServer', () => {
  it('sends a star and a read mark to the message in its folder', async () => {
    await pushFlagToServer(storage(), email, { tag: 'starred', value: true });
    await pushFlagToServer(storage(), email, { tag: 'read', value: false } as never);
    expect(h.engine!.markAsStarred).toHaveBeenCalledExactlyOnceWith(PATH, 7, true, 'e1');
    expect(h.engine!.markAsRead).toHaveBeenCalledExactlyOnceWith(PATH, 7, false, 'e1');
  });

  // Breaks: a star an extension sets on mail whose number is not known here never reaches the server.
  it('goes by the Message-ID when the number is not known here', async () => {
    await pushFlagToServer(storage(), { ...email, uid: undefined as never, messageId: '<m1@test.example>' }, { tag: 'starred', value: true });
    expect(h.engine!.markAsStarred).toHaveBeenCalledExactlyOnceWith(PATH, 0, true, 'e1');
  });

  // Nothing to address on the server: no engine, neither a UID nor a Message-ID, or no folder.
  it('does nothing when the message has no place on the server', async () => {
    await pushFlagToServer(storage(null), email, { tag: 'starred', value: true });
    await pushFlagToServer(storage(), { ...email, uid: 0 }, { tag: 'starred', value: true });
    expect(h.engine!.markAsStarred).not.toHaveBeenCalled();
    h.engine = null;
    await expect(pushFlagToServer(storage(), email, { tag: 'starred', value: true })).resolves.toBeUndefined();
  });

  it('swallows a failure and logs what it was, not what the server said', async () => {
    h.engine!.markAsStarred = vi.fn(async () => { throw Object.assign(new Error(`NO STORE in ${PATH} failed`), { code: 'STORE_ERROR' }); });
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      await pushFlagToServer(storage(), email, { tag: 'starred', value: true });
    } finally {
      logs.stop();
    }
    expect(logs.containing('Sentinel')).toEqual([]);
    expect(logs.containing('Could not push starred for e1 to the server: STORE_ERROR')).toHaveLength(1);
  });
});
