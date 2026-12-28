import { vi } from 'vitest';

const SETTINGS_KEY = 'sarvinbox-settings';

/**
 * Boot the settings bootstrap (`src/bootstrap/app-settings-sync`) as main.tsx
 * does, over an in-memory localStorage and core DB. Call `vi.unstubAllGlobals()`
 * in `afterEach`.
 *
 * `sent`: the keys written to the DB. `raw`: the settings as text, as the window
 * has them after the boot.
 */
export async function bootSettings(local: Record<string, string>, db: Record<string, string> = {}, readDb: () => Record<string, string> = () => ({ ...db })) {
  const storage = new Map(Object.entries(local));
  const sent: string[] = [];
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, String(value)); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  vi.stubGlobal('window', {
    electronAPI: {
      appSettings: {
        getAllSync: readDb,
        set: vi.fn(async (key: string, value: string) => { db[key] = value; sent.push(key); return { success: true }; }),
        delete: vi.fn(async () => ({ success: true })),
      },
    },
    dispatchEvent: vi.fn(),
  });
  vi.resetModules();
  await import('../../src/bootstrap/app-settings-sync');
  await new Promise((resolve) => setTimeout(resolve, 0));
  const parsed = (raw: string | undefined) => (raw === undefined ? undefined : JSON.parse(raw));
  return { raw: storage.get(SETTINGS_KEY), local: () => parsed(storage.get(SETTINGS_KEY)), storage, db, stored: () => parsed(db[SETTINGS_KEY]), sent };
}
