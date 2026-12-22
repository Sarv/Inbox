import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { asPlatformAsync } from '../../../helpers/as-platform';

const h = vi.hoisted(() => ({ authorize: vi.fn(), check: vi.fn(), probe: vi.fn(), restart: vi.fn(), quit: vi.fn(), focus: vi.fn() }));
vi.mock('electron', () => ({ app: { focus: h.focus, quit: h.quit } }));
vi.mock('../../../../electron/services/macos-keychain-access', () => ({ requestMacKeychainAccess: h.authorize, checkMacKeychainState: h.check }));
// The real prepareMacKeychain: this button follows the same check-first rule as startup.
vi.mock('../../../../electron/services/secure-storage-startup', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../electron/services/secure-storage-startup')>(), probeSecureStorage: h.probe,
}));
vi.mock('../../../../electron/services/secure-storage-relaunch', () => ({ relaunchForSecureStorage: h.restart }));

const LOCKED = { state: 'locked', status: 0, flags: 0 };
const OPEN = { state: 'open', status: 0, flags: 7 };

let requestSecureStorageAccess: typeof import('../../../../electron/services/secure-storage-access')['requestSecureStorageAccess'];
beforeEach(async () => {
  vi.resetModules();
  ({ requestSecureStorageAccess } = await import('../../../../electron/services/secure-storage-access'));
  vi.useFakeTimers(); h.authorize.mockReset(); h.probe.mockReset(); h.restart.mockReset(); h.quit.mockReset(); h.focus.mockReset();
  h.check.mockReset(); h.check.mockResolvedValue(LOCKED);
});
afterEach(() => vi.useRealTimers());

describe('native secure-storage access requests', () => {
  it('shares one pending OS prompt across callers and keeps already-working storage in process', async () => {
    await asPlatformAsync('darwin', async () => {
      let resolve!: (value: { status: number; outcome: string }) => void;
      h.authorize.mockReturnValueOnce(new Promise(done => { resolve = done; }));
      h.probe.mockReturnValue(true);
      const first = requestSecureStorageAccess(); const second = requestSecureStorageAccess();
      // The prompt now follows the (shared) state check, so wait for it rather than count ticks.
      expect(first).toBe(second); await vi.waitFor(() => expect(h.authorize).toHaveBeenCalledOnce());
      expect(h.check).toHaveBeenCalledOnce();
      resolve({ status: 0, outcome: 'authorized' });
      expect(await first).toEqual({ status: 0, outcome: 'authorized', restarting: false });
      expect(h.restart).not.toHaveBeenCalled();
    });
  });

  it.each(['cancelled', 'unavailable'] as const)('does not relaunch or probe after %s authorization', async outcome => {
    await asPlatformAsync('darwin', async () => {
      h.authorize.mockResolvedValueOnce({ status: -128, outcome });
      expect((await requestSecureStorageAccess()).outcome).toBe(outcome);
      expect(h.probe).not.toHaveBeenCalled(); expect(h.restart).not.toHaveBeenCalled();
    });
  });

  it('schedules one clean relaunch when successful OS authorization leaves a failed native cache', async () => {
    await asPlatformAsync('darwin', async () => {
      h.authorize.mockResolvedValueOnce({ status: 0, outcome: 'authorized' }); h.probe.mockReturnValue(false);
      expect(await requestSecureStorageAccess()).toEqual({ status: 0, outcome: 'authorized', restarting: true });
      expect(h.restart).toHaveBeenCalledOnce(); expect(h.quit).not.toHaveBeenCalled();
      await requestSecureStorageAccess();
      expect(h.authorize).toHaveBeenCalledOnce(); expect(h.restart).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync(); expect(h.quit).toHaveBeenCalledOnce();
    });
  });

  it('does not pretend authorization fixed storage when the restart fails', async () => {
    await asPlatformAsync('darwin', async () => {
      h.authorize.mockResolvedValueOnce({ status: 0, outcome: 'authorized' }); h.probe.mockReturnValue(false);
      h.restart.mockImplementationOnce(() => { throw new Error('restart failed'); });
      await expect(requestSecureStorageAccess()).rejects.toThrow('restart failed');
      expect(h.quit).not.toHaveBeenCalled();
    });
  });

  it('does not request Mac authorization on other platforms', async () => {
    await asPlatformAsync('linux', async () => {
      expect((await requestSecureStorageAccess()).outcome).toBe('unavailable');
      expect(h.authorize).not.toHaveBeenCalled(); expect(h.restart).not.toHaveBeenCalled();
    });
  });

  // The out-of-sync keychain refuses every unlock (-25293) while open: the
  // button must not ask it, nor report that refusal instead of probing.
  it('probes an open keychain without focusing the app or requesting an unlock', async () => {
    await asPlatformAsync('darwin', async () => {
      h.check.mockResolvedValue(OPEN); h.probe.mockReturnValue(true);
      expect(await requestSecureStorageAccess()).toEqual({ status: 0, outcome: 'authorized', restarting: false });
      expect(h.authorize).not.toHaveBeenCalled(); expect(h.focus).not.toHaveBeenCalled(); expect(h.restart).not.toHaveBeenCalled();
    });
  });

  it('relaunches once when an open keychain still fails the in-process probe', async () => {
    await asPlatformAsync('darwin', async () => {
      h.check.mockResolvedValue(OPEN); h.probe.mockReturnValue(false);
      expect(await requestSecureStorageAccess()).toEqual({ status: 0, outcome: 'authorized', restarting: true });
      expect(h.authorize).not.toHaveBeenCalled(); expect(h.restart).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync(); expect(h.quit).toHaveBeenCalledOnce();
    });
  });

  it('focuses the app before asking macOS to unlock a locked keychain', async () => {
    await asPlatformAsync('darwin', async () => {
      h.authorize.mockResolvedValueOnce({ status: 0, outcome: 'authorized' }); h.probe.mockReturnValue(true);
      await requestSecureStorageAccess();
      expect(h.focus).toHaveBeenCalledExactlyOnceWith({ steal: true });
      expect(h.focus.mock.invocationCallOrder[0]).toBeLessThan(h.authorize.mock.invocationCallOrder[0]!);
    });
  });

  it('probes when a refused unlock leaves the keychain open, and reports it when it stays locked', async () => {
    await asPlatformAsync('darwin', async () => {
      h.authorize.mockResolvedValue({ status: -25293, outcome: 'unavailable' }); h.probe.mockReturnValue(true);
      h.check.mockResolvedValueOnce(LOCKED).mockResolvedValueOnce(OPEN);
      expect(await requestSecureStorageAccess()).toEqual({ status: -25293, outcome: 'authorized', restarting: false });
      expect(h.probe).toHaveBeenCalledOnce();
      expect(await requestSecureStorageAccess()).toEqual({ status: -25293, outcome: 'unavailable' });
      expect(h.probe).toHaveBeenCalledOnce(); expect(h.restart).not.toHaveBeenCalled();
    });
  });
});
