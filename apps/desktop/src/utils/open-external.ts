/**
 * The one rule for which links from a message leave the app, and the one way
 * they leave.
 *
 * Every surface that shows a message body needs this — the standard view's
 * framed body (SandboxedEmailBody), a text message (PlainTextBody), the chat
 * view's link clicks, and the chat's right-click "Open link". Each used to
 * carry its own copy of the check, and the copies drifted: one lower-cased the
 * scheme and the other did not, so a sender's `MAILTO:` link took the web-link
 * path in one view and not the other; and a text message opened a `mailto:`
 * link while the chat view did nothing with it.
 */

/**
 * Whether a link is a `mailto:` one — in any case. A URL scheme is
 * case-insensitive (RFC 3986 §3.1), so `MAILTO:` is the same link.
 */
export function isMailtoLink(url: string): boolean {
  return url.toLowerCase().startsWith('mailto:');
}

/**
 * Whether the app hands a link from a message to the browser.
 *
 * Not an in-document jump (`#…`), which the standard view follows itself
 * (`followJump`), and not `mailto:`, which is never a web page. `openMessageLink`
 * opens that one too; the standard view asks for a window, which main hands to
 * the mail program.
 */
export function opensExternally(url: string): boolean {
  return !!url && !url.startsWith('#') && !isMailtoLink(url);
}

/**
 * Hand a link to the system: through the main process in Electron, a new tab
 * anywhere else. In Electron main's external-link gate decides, not this file:
 * it re-checks the scheme, hands a `mailto:` to the mail program and, unless a
 * web link is one the app wrote or a site the user chose "Don't ask again" for,
 * shows a warning naming the host first.
 */
function handToSystem(url: string): void {
  if (window.electronAPI?.app?.openExternal) {
    void window.electronAPI.app.openExternal(url);
  } else {
    window.open(url, '_blank');
  }
}

/**
 * Open a web link outside the app, in the system browser. A link
 * `opensExternally` refuses opens nothing, and the answer is false.
 */
export function openExternalLink(url: string): boolean {
  if (!opensExternally(url)) return false;
  handToSystem(url);
  return true;
}

/**
 * Open a link the user clicked in a message: a web link in the browser, a
 * `mailto:` link in the system's mail program. A jump inside the message (`#…`)
 * opens nothing, and the answer is false.
 *
 * A module-level function, so its identity never changes and the chat view can
 * take it as it is, without a new handler on every render.
 */
export function openMessageLink(url: string): boolean {
  if (!isMailtoLink(url)) return openExternalLink(url);
  handToSystem(url);
  return true;
}
