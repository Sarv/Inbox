import { describe, expect, it } from 'vitest';

import { isManagedAppSettingKey, MANAGED_APP_SETTING_KEYS } from '../../../../src/config/managed-app-settings';

// The one list of settings the window keeps in main's store: the renderer's
// bootstrap mirrors exactly these, and main's appSettings:set / delete take
// exactly these (CASA 3.1.4). What breaks if this file fails: main refuses a
// setting the window really keeps (it is lost at the next start), or takes a
// key main keeps for itself.
describe('managed app settings', () => {
  it('accepts every key the window mirrors', () => {
    for (const key of MANAGED_APP_SETTING_KEYS) expect(isManagedAppSettingKey(key)).toBe(true);
    expect(MANAGED_APP_SETTING_KEYS).toContain('sarvinbox-settings');
  });

  it.each(['', 'evil-key', '__proto__', 'constructor', 'SARVINBOX-SETTINGS', 42, null, undefined, {}])('refuses %j', (key) => {
    expect(isManagedAppSettingKey(key)).toBe(false);
  });
});
