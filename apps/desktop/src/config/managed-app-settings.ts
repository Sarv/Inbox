/**
 * The app settings the window keeps durable in main's core DB (the
 * `app_settings` table), as localStorage keys.
 *
 * ONE list for both sides: the renderer's settings bootstrap
 * (`src/bootstrap/app-settings-sync.ts`) mirrors exactly these keys, and
 * main's `appSettings:set` / `appSettings:delete` refuse every other key
 * (CASA 3.1.4: the window cannot write or delete a setting the app does not
 * keep — `default-apps.suppress-prompt`, say, which only main writes).
 *
 * Deliberately EXCLUDED:
 *   - secrets: 'sarvinbox-credentials', 'sarvinbox-smtp-credentials' (→ vault)
 *   - account registry: 'sarvinbox-accounts', 'sarvinbox-active-account',
 *     'sarvinbox-smtp-configured' (→ account_registry table / per-account)
 *
 * Pure (zero imports): main imports it from here too.
 */
export const MANAGED_APP_SETTING_KEYS = [
  'sarvinbox-settings',              // the big blob: signatures, inbox, images, profile…
  'sarvinbox-appearance',            // theme, accent, font, density, zoom (src/appearance/)
  'sarvinbox-view-mode',
  'sarvinbox-agent-config',          // AI Assist / agent runtime config
  'sarvinbox-agent-config-version',
  'sarvinbox-ai-settings',           // AI provider settings (API keys stripped → vault)
  'sarvinbox-ai-features',           // AI feature toggles
  'sarvinbox-categorization-prompts',// user's custom AI categorization prompts
  'sarvinbox-keyboard-shortcuts',    // custom keyboard shortcut overrides
  'sarvinbox-collapsed-sections',
  'sarvinbox-skip-discard-confirm',
  'sarvinbox-onboarding-complete',
  'sarvinbox-onboarding-pending',
  'sarvinbox-onboarding-email',
  'sarvinbox-ai-consent',
  'sarvinbox-user-email',
] as const;

/** One of {@link MANAGED_APP_SETTING_KEYS}. */
export type ManagedAppSettingKey = (typeof MANAGED_APP_SETTING_KEYS)[number];

const MANAGED = new Set<string>(MANAGED_APP_SETTING_KEYS);

/** Whether `key` is a setting the window keeps in main's store. */
export function isManagedAppSettingKey(key: unknown): key is ManagedAppSettingKey {
  return typeof key === 'string' && MANAGED.has(key);
}
