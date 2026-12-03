/**
 * The web pages the app's own UI links to, and the one rule for which links
 * open in the browser without a warning (CASA 5.1.2).
 *
 * Main's external-link gate (`apps/desktop/electron/services/external-link-gate.ts`)
 * opens a link that `isAppLink` accepts at once, because the app wrote it; every
 * other address — a link in a message, a sender's unsubscribe page, a scanner
 * provider's privacy policy, an extension's homepage, a sign-up page whose
 * address is configuration — gets a warning that names its host first. The
 * renderer's buttons import these same constants (`@sarvinbox/core/app-links`),
 * so a button and the allowlist cannot drift apart: a button whose URL is not
 * here shows the warning, it never opens silently.
 *
 * Built ONLY from addresses the code already opened before the gate existed.
 * Never add a host nobody has confirmed (see "No invented Sarv hostnames"), and
 * never add an address that comes from configuration or a provider.
 *
 * Pure and import-free, so the renderer can deep-import it without the core
 * barrel.
 */

/** The Sarv logo in the sidebar. */
export const SARV_HOME_URL = 'https://sarv.com';

/** Sarv Inbox's privacy policy (the Gmail notice, Settings → Accounts). */
export const INBOX_PRIVACY_POLICY_URL = 'https://inbox.sarv.com/privacy-policy.html';

/** Where a removed Google account's access is revoked by hand (Settings → Accounts). */
export const GOOGLE_PERMISSIONS_URL = 'https://myaccount.google.com/permissions';

/** Where a personal Microsoft account's consent is removed by hand. */
export const MICROSOFT_PERSONAL_CONSENT_URL = 'https://account.live.com/consent/Manage';

/** Where a work or school Microsoft account's apps are removed by hand. */
export const MICROSOFT_WORK_APPS_URL = 'https://myapps.microsoft.com';

/** Where a web-search key for the Inbox Agent comes from (AI → Agent). */
export const TAVILY_HOME_URL = 'https://tavily.com';

/** Google Translate's text page, which the Translate menu item opens with a message's text. */
export const TRANSLATE_TEXT_URL = 'https://translate.google.com/';

/** How much of a message the Translate menu item sends; the renderer cuts the text to this. */
export const TRANSLATE_MAX_CHARS = 5000;

/** A language tag as Google Translate takes it (`en`, `pt`, `zh-CN`): letters and one subtag. */
const TRANSLATE_TARGET = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/;

/**
 * The Translate menu item's address, built by MAIN from its parts: Google
 * Translate's text page with the source language auto-detected, the target
 * language and the text — the same `sl`, `tl` and `text` parameters, encoded
 * the same way, as the renderer used to build it. Null for anything else (a
 * text that is not a string or is over TRANSLATE_MAX_CHARS, a target that is
 * not a language tag), so a caller can only choose WHAT is translated, never
 * where the browser goes: a URL passed as the text is just text to translate.
 *
 * Not on APP_LINK_PAGES: a translate.google.com link in a message is a proxy to
 * any site (see link-wrappers) and still gets the warning. This address opens
 * without one only because main built it (`openAppBuiltUrl`).
 */
export function translationUrl(text: unknown, targetLanguage: unknown): URL | null {
  if (typeof text !== 'string' || text.length > TRANSLATE_MAX_CHARS) return null;
  if (typeof targetLanguage !== 'string' || !TRANSLATE_TARGET.test(targetLanguage)) return null;
  return new URL(`${TRANSLATE_TEXT_URL}?sl=auto&tl=${encodeURIComponent(targetLanguage)}&text=${encodeURIComponent(text)}`);
}

/**
 * The pages the app links to, each matched EXACTLY — Sarv's own included. The
 * app links to two pages on Sarv's sites, not to the sites: trusting a whole
 * origin would let every page of it (any path a message names) open without
 * a word, and a third-party origin is not ours to vouch for at all (a
 * redirector or a proxy on it would forward anywhere). So `https://sarv.com/pricing`,
 * `https://sarv.com.evil.example/`, `http://sarv.com/`, `https://www.sarv.com/`
 * and the policy with a query added all get the warning.
 */
export const APP_LINK_PAGES: readonly string[] = Object.freeze(
  [
    SARV_HOME_URL,
    INBOX_PRIVACY_POLICY_URL,
    GOOGLE_PERMISSIONS_URL,
    MICROSOFT_PERSONAL_CONSENT_URL,
    MICROSOFT_WORK_APPS_URL,
    TAVILY_HOME_URL,
  ].map((url) => new URL(url).href),
);

/**
 * Whether a link is one the app wrote, so it may open without a warning:
 * exactly one of `APP_LINK_PAGES`, compared after URL parsing (so case in the
 * host and a default port do not matter, and anything added to the address —
 * a path, a query, a fragment, a user name — does). Anything that is not a
 * parseable http(s) URL is not an app link.
 */
export function isAppLink(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  return APP_LINK_PAGES.includes(parsed.href);
}
