import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: "I cannot tell" is read as "offline", and a
// wrong server name is blamed on the internet connection; or a computer without
// a network is told that its right server name is wrong.

const electron = vi.hoisted(() => ({ net: undefined as unknown }));
vi.mock('electron', () => ({ get net() { return electron.net; } }));

import { looksOffline } from '../../../../electron/utils/looks-offline';

describe('looksOffline', () => {
  beforeEach(() => { electron.net = undefined; });

  it('is true only for a definite "no link"', () => {
    electron.net = { isOnline: () => false };
    expect(looksOffline()).toBe(true);
    electron.net = { isOnline: () => true };
    expect(looksOffline()).toBe(false);
  });

  it('is false when nobody can say', () => {
    expect(looksOffline()).toBe(false);
    electron.net = {};
    expect(looksOffline()).toBe(false);
    electron.net = { isOnline: () => { throw new Error('not ready'); } };
    expect(looksOffline()).toBe(false);
  });
});
