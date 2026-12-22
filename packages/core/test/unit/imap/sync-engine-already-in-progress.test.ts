import { describe, expect, it } from 'vitest';

import { SyncEngine } from '../../../src/imap/sync-engine';
import { FakeEmailStorage } from '../../../src/test-support/fake-email-storage';
import { FAILURE_CODES, isUserFacingError } from '../../../src/utils/user-facing-error';

// A second sync while one is running is refused — and that refusal is a
// no-op, not a failure. What breaks if this fails: the window (which tells
// the two apart by the answer's code since CASA 6.2.1, no longer by the
// words) counts every overlapping sync as a failed one, and two in a row
// raise the "mail is not arriving" banner while mail is arriving fine. The
// words stay as they were: the realtime manager's periodic tick reads them.
describe('SyncEngine.syncAll while a sync is running', () => {
  it('refuses with a coded, user-facing "already in progress"', async () => {
    const engine = new SyncEngine(new FakeEmailStorage().asStorage());
    (engine as unknown as { syncState: { isSyncing: () => boolean } }).syncState.isSyncing = () => true;

    const error = await engine.syncAll().then(() => null, (caught: unknown) => caught);

    expect(isUserFacingError(error)).toBe(true);
    expect(error).toMatchObject({ code: FAILURE_CODES.ALREADY_IN_PROGRESS, message: 'Sync already in progress' });
  });
});
