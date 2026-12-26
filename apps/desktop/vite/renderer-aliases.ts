import { resolve } from 'path';

import type { Alias } from 'vite';


/**
 * The renderer's resolve aliases, in ONE place.
 *
 * `@sarvinbox/core` publishes no "./contact-enrichment" or "./folder-mapping"
 * export, and — more importantly — its package barrel re-exports Node-only
 * transports (imapflow / mailparser / nodemailer) that crash the renderer. So the
 * renderer deep-imports these two pure subpaths straight from core SRC instead of
 * the barrel. Every renderer build surface (the real vite build, the vitest run,
 * and the CI bundle-guard build) must agree on these aliases, so they live here
 * and are imported by all three rather than copied into each config.
 *
 * @param desktopDir absolute path to apps/desktop (each config passes its own
 *   __dirname-derived location so the relative hops resolve correctly).
 */
function coreSubpathAliases(desktopDir: string): Record<string, string> {
  return {
    '@': resolve(desktopDir, './src'),
    // Pure (zero imports) — all AI request paths apply the same bearer policy.
    '@sarvinbox/core/ai-provider-auth': resolve(desktopDir, '../../packages/core/src/utils/ai-provider-auth.ts'),
    '@sarvinbox/core/html-escape': resolve(desktopDir, '../../packages/core/src/utils/html-escape.ts'),
    // Pure (html-escape and linkify-it only) — a plain-text message as safe HTML
    // with its line breaks and links, for the reader, the chat view and Print.
    '@sarvinbox/core/plain-text-html': resolve(desktopDir, '../../packages/core/src/utils/plain-text-html.ts'),
    // Pure (empty-body only) — which elements are a signature, and hiding them
    // without ever hiding the whole message.
    '@sarvinbox/core/signature-hiding': resolve(desktopDir, '../../packages/core/src/utils/signature-hiding.ts'),
    // Pure (html-text only) — whether a message that was read has nothing to read.
    '@sarvinbox/core/empty-body': resolve(desktopDir, '../../packages/core/src/utils/empty-body.ts'),
    // Pure (zero imports) — the account forms resolve ssl/starttls/none with the
    // same rule the IMAP and SMTP clients connect with.
    '@sarvinbox/core/connection-security': resolve(desktopDir, '../../packages/core/src/utils/connection-security.ts'),
    // Pure (zero imports) — "is this host that domain or under it", the one
    // rule the SMTP prefill and core's provider detection match hosts by,
    // instead of a substring test that lets imap.acme.com pass for me.com.
    '@sarvinbox/core/host-match': resolve(desktopDir, '../../packages/core/src/utils/host-match.ts'),
    // Pure (tags only) — which folders on the server are a label ("Show in
    // webmail"), and which mail is under it: the sidebar hides exactly the
    // folders whose mail the store lists under the label.
    '@sarvinbox/core/label-folders': resolve(desktopDir, '../../packages/core/src/utils/label-folders.ts'),
    // Pure (link-wrappers, host-match, trim-chars) — the Join button of a meeting.
    '@sarvinbox/core/meeting-link': resolve(desktopDir, '../../packages/core/src/utils/meeting-link.ts'),
    // Pure (host-match and types only) — which sending settings an account
    // uses, the one rule main also connects another account's outbox with.
    '@sarvinbox/core/smtp-config': resolve(desktopDir, '../../packages/core/src/utils/smtp-config.ts'),
    // Pure (zero imports) — the pages the app's own buttons link to, and the one
    // rule main's external-link gate opens without a warning (CASA 5.1.2), so a
    // button's URL and the allowlist cannot drift apart.
    '@sarvinbox/core/app-links': resolve(desktopDir, '../../packages/core/src/utils/app-links.ts'),
    // Pure (trim-chars only) — a URL without its trailing slashes, in linear time.
    '@sarvinbox/core/trailing-slash': resolve(desktopDir, '../../packages/core/src/utils/trailing-slash.ts'),
    // Pure (zero imports) — a long text with its middle cut out, shared with
    // main's external-link warning, which shortens a long address the same way.
    '@sarvinbox/core/truncate-middle': resolve(desktopDir, '../../packages/core/src/utils/truncate-middle.ts'),
    // Pure (zero imports) — a name without case and accents, compared as the contact search compares it.
    '@sarvinbox/core/fold-text': resolve(desktopDir, '../../packages/core/src/utils/fold-text.ts'),
    // Pure (zero imports) — the `<…>` of "Name <addr>" and address tokens, in linear time.
    '@sarvinbox/core/address-tokens': resolve(desktopDir, '../../packages/core/src/utils/address-tokens.ts'),
    // Pure (email-addresses, zod and tldts only) — who a reply goes to, shared with
    // main's AI drafts so both answer a Reply-To the same way.
    '@sarvinbox/core/reply-address': resolve(desktopDir, '../../packages/core/src/utils/reply-address.ts'),
    '@sarvinbox/core/sender-name': resolve(desktopDir, '../../packages/core/src/utils/sender-name.ts'),
    // Pure (libphonenumber-js only) — shared with core so the one implementation
    // doesn't drift into a second renderer copy.
    '@sarvinbox/core/contact-enrichment': resolve(
      desktopDir,
      '../../packages/core/src/contact-enrichment/index.ts',
    ),
    // Pure (only log-labels, itself pure) — same reasoning.
    '@sarvinbox/core/folder-mapping': resolve(
      desktopDir,
      '../../packages/core/src/config/folder-mapping.ts',
    ),
    // Pure (zero imports) — the renderer coalesces concurrent connects with the
    // same helper the main process uses, rather than a second copy of it.
    '@sarvinbox/core/single-flight': resolve(
      desktopDir,
      '../../packages/core/src/utils/single-flight.ts',
    ),
    // Pure (zero imports) — the renderer draws registry icons and screenshots
    // from the same CDN mirror the main process fetches registry documents
    // through, so the rewrite rule has to be the one module, not two.
    '@sarvinbox/core/registry-mirror': resolve(
      desktopDir,
      '../../packages/core/src/extensions/registry-mirror.ts',
    ),
    // Pure (zero imports) — the attachment allow-list and viewer classification.
    // The renderer MUST see the same module the `sarv-attachment://` handler
    // uses: if the two ever disagreed about what a file is, the renderer would
    // render something main typed as a different thing. That is the whole reason
    // it is a deep import rather than a renderer copy.
    '@sarvinbox/core/attachment-kind': resolve(
      desktopDir,
      '../../packages/core/src/utils/attachment-kind.ts',
    ),
    // Pure (one type-only import) — the panel bridge's wire format. The frame
    // relay in the renderer MUST parse requests with the same module main
    // validates them with, or a shape one accepts and the other rejects becomes
    // a panel that hangs on a reply that never comes.
    '@sarvinbox/core/panel-bridge': resolve(
      desktopDir,
      '../../packages/core/src/extensions/panel-bridge.ts',
    ),
    // Pure (email-addresses + tldts, both browser-safe) — the remote-image
    // allowlist's normalisation and matching. The renderer decides block-vs-load
    // with the SAME module the Security page adds entries with, so an allowance
    // the reader can type is never one the body renderer fails to match.
    '@sarvinbox/core/image-allowlist': resolve(
      desktopDir,
      '../../packages/core/src/utils/image-allowlist.ts',
    ),
    // Pure — the renderer's Sentry filter scrubs with the SAME code as main's,
    // so neither side lets an address through that the other would catch.
    '@sarvinbox/core/telemetry-scrub': resolve(
      desktopDir,
      '../../packages/core/src/utils/telemetry-scrub.ts',
    ),
    // Pure (html-to-text, which is browser-safe) — the chat view decides which
    // mail to render as sent with the SAME predicate the sync layer tags with,
    // so the two can never disagree about what a blast is.
    '@sarvinbox/core/bulk-mail': resolve(
      desktopDir,
      '../../packages/core/src/utils/bulk-mail.ts',
    ),
    // Pure (zero imports) — the catalogue's shelf vocabulary. The Browse tab
    // labels and filters by the SAME list the registry parser folds an author's
    // manifest onto, so a shelf the parser can produce is never one the filter
    // has no name for.
    '@sarvinbox/core/extension-categories': resolve(
      desktopDir,
      '../../packages/core/src/extensions/categories.ts',
    ),
    // Pure (zero imports) — what a row in the outbox MEANS. The Outbox screen
    // labels a send with the SAME classifier the main process schedules and
    // cancels by, so "Scheduled" on screen can never be a row the drain treats
    // as an ordinary retry.
    '@sarvinbox/core/send-status': resolve(
      desktopDir,
      '../../packages/core/src/smtp/send-status.ts',
    ),
    // Pure (zero imports) — the List-Unsubscribe parser. The button the reader
    // clicks and the main-process handler that acts on it read the header with
    // the same module: one deciding a one-click POST is allowed while the other
    // disagrees is an unauthenticated write on the reader's behalf.
    '@sarvinbox/core/unsubscribe': resolve(
      desktopDir,
      '../../packages/core/src/utils/unsubscribe.ts',
    ),
    // Pure (zero imports) — the blocklist preferences, read by the Blocklists
    // tab with the SAME function main reads them with, so the ticks a user
    // sees are the lists that are actually queried.
    '@sarvinbox/core/blocklist-prefs': resolve(
      desktopDir,
      '../../packages/core/src/utils/blocklist-prefs.ts',
    ),
    // Pure (zero imports) — the sender-identity policy (BIMI logos, favicons,
    // Gravatar). The General tab's checkboxes and the policy pushed to main
    // are read with the SAME function main normalises with, so "on by
    // default" means on in the checkbox AND in the process doing the lookup.
    '@sarvinbox/core/sender-identity-policy': resolve(
      desktopDir,
      '../../packages/core/src/utils/sender-identity-policy.ts',
    ),
    // Pure (folder-mapping + message-id, and log-labels/fnv1a under them) — which rows of a
    // thread ARE the conversation, and in what order. The thread view, the
    // message list and the AI view must answer with the SAME predicate main
    // counts, drafts and schedules by, or a draft renders as a sent message in
    // one place and a list row's "(N)" disagrees with the thread it opens.
    '@sarvinbox/core/conversation-membership': resolve(
      desktopDir,
      '../../packages/core/src/utils/conversation-membership.ts',
    ),
    // Pure (fnv1a + message-id) — the first-email split cache's key, validity
    // and retry rules. Main writes the cache and the renderer reads and runs
    // it; two copies of "is this split still current?" would show a stale
    // split or re-run the AI on every open.
    '@sarvinbox/core/first-split': resolve(
      desktopDir,
      '../../packages/core/src/utils/first-split.ts',
    ),
    // Pure (mailguard/quote + html-to-text, both browser-safe, and already in
    // the renderer graph through bulk-mail) — the quote-marker corpus and the
    // marker count the chat view falls back to, shared with contact mining and
    // bulk classification so the corpus never has a second copy.
    '@sarvinbox/core/quoted-text': resolve(
      desktopDir,
      '../../packages/core/src/utils/quoted-text.ts',
    ),
    // Pure (html-to-text, browser-safe, and already in the renderer graph
    // through quoted-text) — the one HTML-to-plain-text conversion. The AI
    // split's no-loss check reads Standard's segments line by line with it.
    // Pure (zero imports) — what the AI did to an email, read the same way by
    // the list's AI icon and the main process that records it.
    '@sarvinbox/core/ai-actions': resolve(desktopDir, '../../packages/core/src/utils/ai-actions.ts'),
    '@sarvinbox/core/html-text': resolve(
      desktopDir,
      '../../packages/core/src/utils/html-text.ts',
    ),
    // Pure (zero imports) — the one FNV-1a. The duplicate-message bucket key
    // and the split fingerprint must hash exactly like the read model's.
    '@sarvinbox/core/fnv1a': resolve(
      desktopDir,
      '../../packages/core/src/utils/fnv1a.ts',
    ),
    // Pure (imap-errors -> oauth-errors -> oauth/types; no transports) — the AI
    // failure classifier. A renderer-side AI run must classify transient vs
    // permanent failures exactly as main's categorizer does, or one retries
    // what the other gave up on.
    '@sarvinbox/core/ai-error': resolve(
      desktopDir,
      '../../packages/core/src/utils/ai-error.ts',
    ),
    // Pure (zero imports; guards `process`) — the structured logger, so
    // renderer lines reach app.log with the same `[ts] [LEVEL] [name]` shape as
    // main's instead of raw console output.
    '@sarvinbox/core/logger': resolve(
      desktopDir,
      '../../packages/core/src/utils/logger.ts',
    ),
    // Pure (zero imports) — the OpenPGP lookup / auto-encrypt preferences, read
    // by the Encryption tab with the same function main decides lookups with.
    '@sarvinbox/core/pgp-prefs': resolve(desktopDir, '../../packages/core/src/pgp/prefs.ts'),
    // Pure (zero imports) — the one sentence every OpenPGP failure shows, so the
    // reader and the Encryption tab say exactly what main answers (CASA 4.1.4).
    '@sarvinbox/core/pgp-failure': resolve(desktopDir, '../../packages/core/src/pgp/failure.ts'),
    // Pure (error-class-name only) — what a failure WAS ({ name, code, status })
    // and nothing it was working on, so a renderer catch can log a provider or
    // parse failure without the mail text its message quotes.
    '@sarvinbox/core/error-diagnostic': resolve(desktopDir, '../../packages/core/src/utils/error-diagnostic.ts'),
    // Pure (zero imports) — the stable codes an IPC failure answer carries
    // (CASA 6.2.1), so the window branches on the same code main sends
    // instead of reading the words of an error.
    '@sarvinbox/core/user-facing-error': resolve(desktopDir, '../../packages/core/src/utils/user-facing-error.ts'),
    // Pure (provider registry, IMAP presets, and the logger and error-class-name
    // the registry uses) — where a Sarv token may be sent, so the Blocklists tab
    // warns about the same reputation address main refuses.
    '@sarvinbox/core/token-destinations': resolve(desktopDir, '../../packages/core/src/oauth/token-destinations.ts'),
    // Pure (zero imports) — what a log line may say about text that is not
    // ours (field names, sizes, a URL's scheme), so renderer lines describe a
    // search or a model's answer by the same rules as main's.
    '@sarvinbox/core/log-text': resolve(desktopDir, '../../packages/core/src/utils/log-text.ts'),
    // Pure (fnv1a only) — the stand-ins a log line uses for the account, a
    // user-named folder, label or AI category, the same hash main writes.
    '@sarvinbox/core/log-labels': resolve(desktopDir, '../../packages/core/src/utils/log-labels.ts'),
    // Pure (zero imports) — whether an image's src is a known open-tracking
    // pixel, in linear time: the thread summary drops images by the same test
    // as main's LLM cleaner, instead of a copy of the regex that was quadratic
    // on a src a sender wrote.
    '@sarvinbox/core/tracker-image': resolve(desktopDir, '../../packages/core/src/utils/tracker-image.ts'),
    // Pure (conversation-membership only) — the one order of a mail list and
    // what puts a conversation in an inbox section, so the window shows a page
    // in the order the database and the All Inboxes merge cut it in.
    '@sarvinbox/core/thread-order': resolve(desktopDir, '../../packages/core/src/utils/thread-order.ts'),
  };
}

/**
 * The renderer's resolve aliases, in the order they are matched.
 *
 * Node builtins are NOT handled here. They are browserSafeBuiltinsPlugin()'s
 * job, because `vite-plugin-electron-renderer` resolves them in a `'pre'`
 * `resolveId` hook that outranks Vite's alias plugin outright — see
 * vite/browser-safe-builtins.ts for why an alias entry cannot win that race and
 * what losing it does to the window.
 *
 * @param desktopDir absolute path to apps/desktop (each config passes its own
 *   __dirname-derived location so the relative hops resolve correctly).
 */
export function rendererAliases(desktopDir: string): Alias[] {
  return Object.entries(coreSubpathAliases(desktopDir)).map(([find, replacement]) => ({
    find,
    replacement,
  }));
}
