# Project Conventions

## Tests are part of the change, not a follow-up

Every new feature and every fix ships with tests, in the SAME change. This is a
mail client: a regression doesn't look like a crash, it looks like mail that
quietly stops arriving, a body that never downloads, a flag that flips back, or a
count that disagrees with the list. Nobody notices for days. The suite is the
only thing that does.

**Required for any behavioural change:**

1. **Write the tests with the code.** Aim for 100% of the lines and branches you
   added or touched; ≥90% is the floor. Coverage of the *new* code, not the repo
   average — `pnpm test:coverage` reports per file.
2. **Name the regression.** Each test (or block) carries a one-line comment
   saying what breaks if it fails. A test whose purpose isn't stated gets deleted
   by someone later, and with it the protection.
3. **Cover the failure paths, not just the happy one.** For anything touching
   IMAP/SMTP/storage that means: a transient error (connection blip, timeout,
   rate limit) vs a permanent one, a partial/interrupted run, an idempotent
   re-run, and the multi-account case. Most real bugs here were a transient
   condition treated as permanent, or a retry that double-applied.
4. **Run the WHOLE suite before you call it done** — `pnpm test`, not just your
   own file. The point is proving the change didn't break something already
   working. A green new test next to a red old one is a failed change.
5. **A pre-existing test that now fails is a decision, never an obstacle.**
   Either the behaviour genuinely changed (update the test AND say so, in the
   commit message) or you broke something (fix the code). Never delete, skip or
   loosen a test to get to green.
6. **Don't assert a bug into permanence.** If current behaviour looks wrong,
   raise it instead of pinning it. When you must record a known gap, say so
   explicitly in the test name and comment so the next person can tell a
   deliberate limitation from an accident.

Test layers, the shared IMAP/storage fakes, and the better-sqlite3 ABI split
(handled for you — see below) are documented in
[docs/TESTING.md](docs/TESTING.md). CI
runs every suite on every push and pull request — keep it green.

## Logging: ALWAYS use the shared logger, NEVER raw `console.*`

Never write `console.log` / `console.warn` / `console.error` in product code. Use
the shared logger so every line is structured (`[timestamp] [LEVEL] [name]`) and
lands in `app.log` consistently:

- Import it: `import { logger } from '@sarvinbox/core'` (or `createLogger('Name')`
  for a component-scoped logger). Re-exported from the core barrel.
- `logger.info` / `logger.warn` / `logger.error` / `logger.debug`.
- **HOT-PATH / per-item logs** (per-email, per-query, per-IDLE-event): `logger.debug`
  and `logger.trace` are level-gated in main (a release runs at `info`, so they
  are dropped there; in the renderer they still run, and a release only declines
  to forward them to app.log), but a dev run and any `SARV_LOG_LEVEL=debug` run
  write every one, and each write is a synchronous main-thread cost. So gate them behind an
  env flag AND use the logger: `if (DEBUG_X) logger.debug(...)`. A per-item log that fires thousands of times
  on a large/first sync will stall the event loop — this is a real perf bug, not
  just noise. Prefer aggregated summaries (see the IDLE-event aggregation in
  `sync-handlers.ts`) over per-item lines.
- Raw `console.*` reaches `app.log` via the dev tee but UNSTRUCTURED — don't rely
  on it. Migrate any `console.*` you touch to the logger.
- **Never log mail or user text.** A release `app.log` gets main's
  info/warn/error AND the renderer's log/info/warn/error (forwarded over IPC);
  the user attaches it to bug reports, and opted-in crash reports carry recent
  lines. So no subjects, bodies, HTML, snippets, AI prompts or answers built
  from mail or drafts, search text, attachment names, URLs from mail, display
  names, or a whole options/record object. Log counts, lengths, booleans, ids,
  field NAMES (`setFieldNamesForLog`), a URL's scheme (`urlSchemeForLog`) and
  `errorDiagnostic(error)` instead of the error, whose message can quote any of
  those. Prove it with a sentinel test (`captureLogs`).
- **Names that belong to the user are labels in a log line.** An account id
  spells out its owner's address (`acct-<local part>-<domain>--<host>`):
  write `accountLogLabel(id)`. A folder, Gmail label, keyword or AI category
  the user created is text they typed: `folderLogLabel(path)` (system folders
  stay readable), `labelLogLabel(name)`, `categoryLogLabel(slug, isSystem)`.
  An absolute path names the user through their home folder: `logPath(p)` in
  main (`<userData>/…`, `~/…`), `pathForLog` / `basename` elsewhere. The file
  logger rewrites the home folder as `~` and, in a release, account ids it
  finds, and crash reports get the same — a backstop, not a licence.

## Native modules: better-sqlite3 has TWO ABIs — never flip it by hand

`better-sqlite3` is a compiled addon and is valid for exactly ONE ABI at a time.
The desktop app runs inside **Electron** (its own `NODE_MODULE_VERSION`, e.g. 149
for Electron 44); the test suites run in **plain Node** (e.g. 137 for Node 24).
Whichever it was last built for, the other one fails to load:

```
was compiled against a different Node.js version using
NODE_MODULE_VERSION 137. This version of Node.js requires NODE_MODULE_VERSION 149.
```

**The flip is automatic — don't do it manually.** Every test script rebuilds for
Node first and the dev scripts rebuild for Electron first (`node
scripts/native-abi.mjs <node|electron>`, a no-op when the addon already reports
the target ABI). So `pnpm test` and `pnpm dev:desktop` can be run in any order,
as often as you like. `sh scripts/dev.sh` does the same.

Do NOT run `node scripts/native-abi.mjs node` (or `pnpm test:node-abi`) on its
own to "fix" a test run, and never leave the tree on the Node ABI: the next
launch of the app is then a boot with no database at all. **That is not a
cosmetic failure — it has destroyed data.** Every core-DB read is wrapped in a
`try/catch` that returns an empty result, so a broken addon does not look like an
error to the code that consumes it; it looks like an app with no accounts, no
folders and no mail. On 2026-09-09 that made the startup orphan-DB sweep read an
unreadable account registry as "zero accounts exist" and delete both live
mailbox DBs.

The lesson generalises beyond this module: **an unreadable store and an empty
store are the same value and opposite facts.** Any code path that DELETES must
source its keep-set from a read that can fail loudly (`readRegistryAccounts`,
not the swallowing `listRegistryAccounts`) and must do nothing when it does.

See [docs/TESTING.md](docs/TESTING.md) for the rebuild lock and the ABI probe.

## Releases: push a tag — GitHub builds and publishes, never you

A release IS a pushed git tag. Nothing is built, signed, uploaded or published
from a local machine, ever.

- **Cut one with `pnpm release:patch`** (or `minor` / `major`, or an explicit
  version). `scripts/release.sh` bumps `package.json` and
  `apps/desktop/package.json` in lockstep, moves whatever stands under
  `## [Unreleased]` in CHANGELOG.md into the new version section, commits
  `chore(release): X`, tags `vX`, and pushes the branch and the tag.
- **The tag is the trigger.** `.github/workflows/release.yml` fires on `v*` and
  builds macOS, Linux and Windows each on their own runner, then publishes the
  GitHub release carrying every artifact and marks it Latest — only after the
  full test suite and every per-platform check (including a smoke launch)
  pass. Publishing is immediate: auto-update ships it to every installed copy
  within the hour, so what reaches the tag must already be release-ready.
- **Never run electron-builder, or upload/publish a release, by hand.** The app
  has two compiled native addons (better-sqlite3, lzma-native) and a native
  addon can only be built ON the platform it runs on, so a local cross-build
  ships a darwin `.node` inside the Windows and Linux artifacts and they crash
  on launch. That is not hypothetical: this script used to run
  `electron-builder --win` and `--linux` on macOS, both lines ending in
  `|| echo`, so the broken artifacts shipped and the failure was invisible.
- **Write the user-facing notes under `## [Unreleased]` BEFORE cutting.** A
  non-empty `[Unreleased]` becomes the release body verbatim and the
  commit-derived bullets are discarded — they are only printed for
  cross-checking. Anything missing there is missing from the release, and the
  changelog is the only place a user finds out what changed.
- `NO_PUSH=1` commits and tags locally without pushing; `--pr` routes the bump
  through a pull request when branch protection forbids a direct push. See
  [docs/RELEASING.md](docs/RELEASING.md).

## Branches: feature-friendly names, never `claude/…` (thumb rule)

Name every branch after the change it carries, as `<type>/<short-feature-name>`
in lowercase kebab-case, where `<type>` matches the Conventional Commit type:
`feature/outlook-sign-in`, `fix/crash-report-privacy`,
`docs/sarv-inbox-privacy-policy`, `chore/bump-electron`.

- **Never create or push a branch named `claude/…`** (or any auto-generated
  name), even if a tool or session setup suggests one. If a session starts on
  such a branch, move the work to a feature-named branch before pushing.
- Once a branch's pull request is merged, delete the branch (remote and local).
- `main` is protected: changes reach it through a pull request, never a
  direct push.

## Debugging: there IS a log file — read it, don't ask

When the user reports a problem ("X is not working", "why is it doing Y",
"something strange"), **read the app log yourself FIRST** instead of asking them
to paste logs or assuming logs only go to the terminal. In dev, console output
is tee'd to a rolling `app.log` file (see `main.ts` — "Tee console output to a
rolling app.log file when running locally").

- **Dev log file:** `~/Library/Application Support/Sarv Inbox Dev/app.log`
  (userData dir is `Sarv Inbox Dev` in dev — distinct from the release `Sarv Inbox`).
- The same userData dir holds the account DBs (`sarvinbox-<hash>.db`,
  `oauth-accounts.json`, `imap-account.json`, `db-key.bin`) — check these to tell
  **data-loss from a UI/init state** (e.g. the onboarding screen appears when the
  main process hasn't initialised storage yet, NOT because accounts were deleted).
- It can be large (tens of MB) — use `tail` / `grep` / `awk` with time-window
  filters, never read the whole file.
- Editing main-process files while `pnpm dev:desktop` is running RESTARTS the main
  process (vite-plugin-electron) under the open renderer window; a brief
  "Storage not initialized" burst + onboarding screen during that restart is
  expected, not a reset.

## Cross-platform: macOS, Windows AND Linux (always assume all three)

This is an Electron desktop app that ships on **macOS, Windows, and Linux**.
Every change — especially in the main process, filesystem, and OS-integration
code — must work on all three. Never hardcode a macOS-only assumption.

- **Paths**: always build paths with `path.join()` / `path.resolve()`, never
  string-concatenate with `/` or `\`. Anchor user data at `app.getPath('userData')`
  (and friends), never a hardcoded `~/Library/...` or `/tmp`.
- **`safeStorage` availability differs by OS.** macOS (Keychain) and Windows
  (DPAPI) essentially always support encryption; **Linux depends on an available
  keyring/Secret Service (libsecret) and is often UNAVAILABLE** (headless, no
  gnome-keyring/kwallet). Never assume `safeStorage.isEncryptionAvailable()` is
  true — branch on it, fall back safely (clearly-marked plaintext, never silent
  data loss), and surface the reduced-security state to the user. This governs
  the credential vault (`secure-credential-store.ts`) and the future DB key.
- **File modes / permissions**: `fs.writeFile(..., { mode: 0o600 })` is honored
  on macOS/Linux but is effectively a no-op on Windows (NTFS uses ACLs). Set it
  anyway (harmless), but do NOT rely on POSIX modes as the security boundary on
  Windows.
- **Filesystem case-sensitivity**: Linux is case-sensitive; macOS/Windows are
  usually case-insensitive. Keep import paths and filenames exact.
- **No shell-specific commands** in runtime code; prefer Node/Electron APIs
  (`shell.openExternal`, `shell.openPath`) over spawning platform shells.
- **Line endings**: write `\n`; don't depend on `\r\n`.
- When adding OS-integration code, mentally test the Linux-no-keyring and
  Windows paths, not just macOS.

## Reuse over duplication (thumb rule — applies to everything you touch)

Never duplicate logic. Whenever you touch code, actively look for existing
duplication and repeated patterns:

- If the same logic already exists elsewhere, import and reuse it — do not copy it.
- If you find yourself writing (or seeing) the same pattern in two or more
  places, extract it into a shared helper and use it everywhere it applies.
- Put shared, framework-agnostic helpers in `packages/core/src/utils/` and
  export them via the `utils` barrel so both core and the Electron main process
  can import them from `@sarvinbox/core`.
- When you fix or refactor a function, sweep the immediate area for sibling
  copies of the same pattern and fold them into the shared helper too.

Prefer small, pure, single-responsibility helpers that are easy to unit test.

Established shared helpers (extend this list as you add more):
- `buildAIChatRequestOptions(provider)` — `packages/core/src/utils/ai-provider-auth.ts`.
  Restricts Chat Completions vendor options to the configured provider; reused
  by model verification, renderer completions and both background categorizers.
- `withTimeout(promise, ms, message)` — `packages/core/src/utils/timeout.ts`.
  The single source for the "race a promise against a timeout" pattern; it also
  clears the timer. Use it instead of hand-rolling `Promise.race([p, setTimeout(reject)])`.
- `sealJson` / `openJson` (and `sealString` / `openString`) —
  `apps/desktop/electron/services/safe-storage-envelope.ts`. The ONE at-rest
  envelope (`ENC1:` safeStorage / marked `PLAIN1:` fallback) for main-process
  secret stores; opening throws on a locked keychain or unknown format, never
  returns empty. Use it for any new store instead of hand-rolling the envelope.
- `useMountedTimeout()` — `apps/desktop/src/hooks/useMountedTimeout.ts`. A
  renderer component's delayed DOM work (scroll into view, focus once mounted)
  that is skipped if the component has unmounted by then. Use it instead of a bare
  `setTimeout` that touches `document`.
- `resolveConnectionSecurity(config)` — `packages/core/src/utils/connection-security.ts`
  (renderer: `@sarvinbox/core/connection-security`). The one rule for how an
  IMAP/SMTP connection is secured: 'ssl' | 'starttls' (upgrade REQUIRED) | 'none'
  (explicit opt-out); legacy configs resolve from `secure`, OAuth never to 'none'.
  Use it in clients and account forms instead of reading `secure`. Its
  `TransportOptIns` is encryption only (`allowPlaintext`): the old
  `allowInsecureTLS` ("allow self-signed") is retired and ignored everywhere.
  'none' is for a server on this computer only: both clients refuse any other
  host before a socket opens (`refusesPlaintext`, code `PLAINTEXT_NOT_ALLOWED`,
  a security refusal), and forms offer None only where `plaintextAllowedFor(host)`.
- `resolveTlsOptions(config)` — `packages/core/src/utils/tls.ts`. The ONLY place
  a mail connection's TLS options are built: always `rejectUnauthorized: true`
  with a TLS 1.2 floor; with a `certificatePin` (password accounts only) the
  approved leaf is the sole trust anchor (`ca` + `allowPartialTrustChain`, which
  Electron's BoringSSL needs) and `checkServerIdentity` accepts only that exact
  SHA-256. Never set `rejectUnauthorized` anywhere else —
  `test/unit/utils/tls-guard.test.ts` fails if you do; the one exception is
  `inspectServerCertificate` (`certificate-inspection.ts`), which fetches a
  certificate to SHOW and carries no credential. `isCertificateUntrustedError` /
  `CERTIFICATE_UNTRUSTED` classify a refused handshake.
- `applyCertificatePin(config, kind, ids)` / `withCertificateApproval(attempt, request, { sameTarget })` —
  `apps/desktop/electron/services/certificate-trust.ts`. Every main connect path
  puts the account's approved certificate (or none) on the config right before
  dialling — replacing any pin the window sent. The trust question is NEVER
  asked automatically: only a connect the user started from a form, which the
  form arms first with `certificates:review` (`allowCertificateReview(id, kind)`
  in the renderer; one account+kind, used by the next connect, 60 s, rate-
  limited), may ask in main's own dialog and retry once — for the same
  `sameTarget` (the account on screen) or not at all. Reconnect ladders,
  background sync, the pool and the Inbox Agent get the refusal at once. Use
  `applyCertificatePin` for any new IMAP/SMTP connect path, and the wrapper only
  for a user-started one; OAuth never gets a pin. Pins live in the vault
  (`AccountSecrets.certificates`), written only by `setAccountCertificatePin`
  with the throwing `writeBlob`. The renderer's `connectAccountId(accounts,
  email, host)` (store/helpers.ts) is the id a connect runs as — arm with it.
- `createLogBudget()` / `writeExtensionLog(logger, budget, line)` /
  `extensionDebugEnabled()` — `packages/core/src/extensions/runtime/log-budget.ts`.
  How many lines a stranger's code may have the main process write, and the one
  writer for them: capped, budgeted, and an extension's info/debug lines only at
  debug level unless `SARV_DEBUG_EXTENSIONS=1` (they can carry mail the
  extension was given). Use it for any new path from extension code into the
  logger, which is a synchronous write.
- `readOsSandboxState(probe)` — `apps/desktop/electron/services/os-sandbox-state.ts`.
  Whether a renderer really is in the OS sandbox: `sandbox: true` keeps reading true
  under `--no-sandbox`. Use it before trusting that layer, and treat anything but
  `active` as not there.
- `conversationStarTargetIds(rows, starring, folders)` —
  `packages/core/src/utils/conversation-membership.ts`. Which messages a
  conversation-level star writes to: the LATEST message when starring, every
  row when unstarring (Outlook / Sarv Mail behaviour). Use it for any new
  thread-wide star control instead of passing the whole thread's ids.
- `resolveNamedOrActiveAccountTarget(accountId?)` / `requireNamedOrActiveStorage(accountId?)` /
  `requireAccountStorage(accountId)` — `apps/desktop/electron/services/account-target.ts`.
  The ONLY way a handler resolves a renderer-named account: no id is the active
  account; a named one is exactly that account's runtime (opened only if the
  registry lists it) or a throw — never a fall back to the active mailbox
  (thread ids, Message-IDs, addresses and label names exist in every account).
  There is no lenient resolver; do not add one.
- `isRegisteredAccountId(id)` — `apps/desktop/electron/services/accounts-registry.ts`.
  Whether an id is a configured account, read through the THROWING
  `readRegistryAccounts`. `ensureAccountRuntime` gates on it, so no path opens
  (or creates) a mailbox DB for an unlisted id; only `accounts:setActive` passes
  `registryChecked` — after its own registry read, or for an ADD backed by
  main's sign-in proof (`noteVerifiedAccount` / `takeVerifiedAccount`,
  `apps/desktop/electron/services/account-add-proof.ts`: recorded by a
  successful `imap:probeCredentials`, one use, ten minutes). A removed id is
  tombstoned (`markAccountRemoved`) so no snapshot or seed writes its row back;
  only a verified re-add clears it.
- `accounts:setActive` is TRANSACTIONAL: `success: false` means main did not
  move (open first, point second; a failure after the pointer moved puts it,
  the persisted pointer and the outbox back). Renderer code may rely on that —
  `selectAccount` resolves `false` on a refusal and leaves the view alone.
- `applyDbKey(db, key)` / `encryptPlaintextDb(db, key, schema?)` —
  `packages/storage-node/src/db-encryption.ts` (import
  `@sarvinbox/storage-node/db-encryption` from the desktop app; it has its own
  entry point so a worker thread does not load the barrel). The ONE way a
  connection gets its key: pins the cipher settings every database was written
  with (`DB_CIPHER_SETTINGS`), reads them back, then keys. Never run
  `PRAGMA key` / `rekey` by hand, and call `pinDbCipher(db)` before an
  `ATTACH … KEY` on a connection it did not key.
- `closeLoopbackServer(server, answering)` / `trackLoopbackResponse(answering, res)` —
  `apps/desktop/electron/utils/loopback-server-close.ts`. Closes an OAuth loopback
  listener from inside the handler that just answered, without cancelling that
  answer's write on Windows. Use it for any local callback listener.
- `vaultRefusalMessage(kind, host, result)` — `apps/desktop/electron/services/vault-credentials.ts`.
  The re-enter message for a saved password main refused to send, or null when
  the lookup was not a settled refusal. Use it in any new connect path, and never
  treat a refusal as `none`, which reads as "not ready yet" and retries silently.
- `useSecureStorageProtected()` — `apps/desktop/src/hooks/useSecureStorageProtected.ts`.
  Whether the OS key store really protects saved secrets on this device (false on
  Linux `basic_text`). Use it for any renderer wording that says a secret is
  "saved securely" or "in the keychain", instead of asking `secureCreds` again.
- `messageBytes(value)` / `MAX_MESSAGE_BYTES` / `createFloodBudget()` —
  `packages/core/src/extensions/runtime/flood-budget.ts`. How large a value from
  extension code is, measured without stringifying it, and how much an extension may
  send. **Measure before `JSON.stringify` on anything a stranger sized**: in Electron 44
  stringifying one flat string of about 256 MB is a fatal V8 error ("Zone Allocation
  failed") that ends the app, and no try/catch sees it.
- `isScannerExtensionAvailable(manager, id)` —
  `apps/desktop/electron/services/attachment-download-protection.ts`. Whether a scanner
  extension can be used for scanning: on, loaded, granted. Scanning is the host's work,
  so do not ask whether its code is running.
- `isPublicAddress(ip)` / `checkPublicHttpsUrl(url, { site })` —
  `packages/core/src/utils/public-destination.ts`. The rules for a fetch whose URL
  a stranger chose (mail content, a sender's DNS): public addresses only (NAT64
  only around a public IPv4), https on port 443, optionally one registrable
  domain. The main-process transport that enforces them at CONNECT time is
  `senderIdentityFetch()` (`apps/desktop/electron/services/sender-identity-fetch.ts`,
  plain Node https with a guarded `lookup`). Use these for any new
  stranger-named fetch instead of `chromiumFetch`, which cannot check the
  address it connects to.
- `setLoopbackCallbackHeaders(res, csp?)` / `loopbackCallbackCsp({ inlineStyle })` —
  `apps/desktop/electron/utils/loopback-callback-headers.ts`. The headers every
  OAuth loopback callback response carries (no-store, no-referrer, deny-all CSP
  with an inline style admitted only by hash, nosniff, `Connection: close`).
  Used by the mail/Sarv and antivirus sign-in listeners; use it for any new one.
- `markDownloadedFromInternet(filePath)` —
  `apps/desktop/electron/services/mark-downloaded.ts`. Gives a file the app
  wrote from mail the OS "downloaded from the internet" mark (Windows
  `Zone.Identifier` stream, macOS `com.apple.quarantine`; a no-op on Linux), so
  Gatekeeper, SmartScreen and Office Protected View warn before it opens. Never
  throws, bounded wait, logs no file name. `writeProtectedAttachment` already
  calls it before its commit; call it for any other path that writes or hands
  an attachment to another app — never for the user's own files (key exports).
- `safeAttachmentFilename(name, fallback?, stemSuffix?)` —
  `packages/core/src/utils/safe-path.ts`. The name of any file written from an
  attachment that the OS opens or shows (the private copy for the default app,
  Downloads, a save dialog's default): `safeFilename`'s cleaning, but a name
  too long for the file system is cut in its STEM, never its extension
  (`….bat.txt` once became `….bat`). A path that opens the file checks the
  bytes against the name it WRITES and refuses when `attachmentExtension`
  differs from the attachment's. Keep `safeFilename` for the legacy cache's
  own names, which older builds wrote with it.
- `PGP_FAILURE_MESSAGE` / `PgpFlowCode` — `packages/core/src/pgp/failure.ts`
  (renderer: `@sarvinbox/core/pgp-failure`), with `logPgpFailure(log, context, error)` /
  `pgpFlowCode(error)` in `apps/desktop/electron/services/pgp-failure.ts`. The ONE
  sentence every OpenPGP failure shows the user, whatever the cause (CASA 4.1.4:
  no decryption oracle); the log line for it (context, then the error's class and
  code, never its message); and the only causes the renderer may act on
  (`locked`, `passphrase-required`). Our OpenPGP error classes carry the
  sentence as their message and the cause as `code`. Never show or log a caught
  OpenPGP error's message, and never add a cause-specific sentence.
- `PgpUnlockPrompt` / `PgpUnlockForm` / `PgpSendUnlockPrompt` —
  `apps/desktop/src/components/PgpUnlockPrompt.tsx`, with
  `lockedSigningKeyFor(request, fromHeader, keyring)` in
  `apps/desktop/electron/services/pgp-failure.ts`. The one unlock prompt (fixed
  guidance, passphrase form, PGP_FAILURE_MESSAGE on failure) the reader and every
  composer show; its `recheck` asks whether the key THIS screen needs is open now
  (never a count of keys unlocked). `lockedSigningKeyFor` is the pre-queue check
  that refuses a send signed with a locked key with the `locked` code, so the
  composer can be reopened with the prompt (`RestoreDraft.pgpUnlock`, with the
  alias it sent as in `RestoreDraft.from`), and the prompt's re-check
  (`pgp:signingKeyLocked`). A send already queued that meets a locked key fails
  with `PGP_UNLOCK_THEN_RETRY_MESSAGE` (code `locked`) for the Outbox.
  `PgpComposeState.downgrade`: encryption asked for but not deliverable — a
  composer never sends then.
- `errorClassName(error)` — `packages/core/src/utils/error-class-name.ts`. The
  class of a thrown value and nothing else, for a log line or error about a
  failure whose message may quote secret data (a decrypted payload, a
  keychain's refusal). Use it instead of `error.message` there.

- `openExternalUrl(url, parentWindow)` — `apps/desktop/electron/services/external-link-gate.ts`.
  The ONE way main hands a URL to the OS: http/https/mailto only, then a warning
  naming the host unless the link is one of the exact pages the app wrote
  (`isAppLink` / `APP_LINK_PAGES` in `packages/core/src/utils/app-links.ts`,
  renderer `@sarvinbox/core/app-links`) or a host the user chose "Don't ask again"
  for. Use it for any path that opens a URL the app did not write (mail, a header,
  an extension, a provider, configuration); never `shell.openExternal` directly —
  `test/unit/electron/external-link-paths.test.ts` lists the only exceptions.
  A new button to a fixed page imports its URL from app-links. An address main
  builds ITSELF from fixed parts (the Translate menu item: `translationUrl` in
  app-links, IPC `app:openTranslation`) opens through `openAppBuiltUrl(url)`
  without the warning; the renderer sends only the values, never a URL, and the
  paths test pins its one caller.
- `isLinkWrapper(url)` / `unwrappedDestination(url)` / `LINK_WRAPPERS` —
  `packages/core/src/utils/link-wrappers.ts`. The known forwarders (Safe Links,
  google.com/url, Translate, shorteners, bulk-mail click trackers) whose first hop
  must never be trusted, and the destination a wrapper carries in a parameter,
  for DISPLAY only. The link gate offers no "Don't ask again" for them.
  Keep the list short; extend it rather than matching hosts by hand.
- `truncateMiddle(text, maxChars, marker?)` — `packages/core/src/utils/truncate-middle.ts`
  (renderer: `@sarvinbox/core/truncate-middle`). A long text with its middle cut
  out, head and tail kept.
- `usableUidValidity(value)` — `packages/core/src/utils/uid-validity.ts`. A
  UIDVALIDITY, or null when it is missing/0/NaN. A stored UID is sent only while
  the live mailbox reports the UIDVALIDITY it was stored under; otherwise find the
  message by Message-ID (the operation queue's `verifyUidSpace`, the drafts'
  `draftRowsForLiveSpace`). `expungeExactly(client, uids, folder)`
  (`packages/core/src/imap/expunge-exactly.ts`) is the one permanent delete: never
  a plain mailbox-wide EXPUNGE of other clients' \Deleted mail, never a refused
  delete reported as done.

- `checkAIEndpoint(url)` — `packages/core/src/utils/ai-provider-auth.ts`. The one
  transport rule for an AI provider address: https to any host, plain http only to
  this computer, never credentials in the URL. Use it (or `aiEndpointOrigin`) for
  anything that sends mail or a key to a provider address.
- `isLoopbackHost(hostname)` — `packages/core/src/utils/loopback.ts`. Whether a
  host is this computer, matched exactly. Use it instead of a prefix check.
- `fetchWithBearerRetry(resolveBearer, send)` — `packages/core/src/utils/bearer-retry.ts`.
  One request with an OAuth bearer, retried once with a fresh one on a 401, and
  `BearerUnavailableError` when none could be minted. Use it instead of writing
  the retry at each call site.
- `toOneLine(text)` — `packages/core/src/utils/log-text.ts`. Text that did not come
  from our code, made safe to write as one line of app.log.
- `hostForLog(host)` — `packages/core/src/utils/log-text.ts`. A server name the window
  or a saved setting supplied, for a log line: one line, cut at 253 characters.
- `readBlob(key)` — `apps/desktop/electron/services/core-db.ts`. A core-DB blob, or
  null when there is none; THROWS when the store cannot be read, where `getBlob`
  answers null. Use it for any store whose readers decide what is gone or what to
  overwrite (the OAuth token store and the credential vault do). Its twin
  `writeBlob(key, data)` THROWS on a failed write, where `setBlob` only logs:
  use it for any write the user is told succeeded (an approved certificate).
  The same pair for small values: `readMeta(key)` / `writeMeta(key, value)`
  against `getMeta` / `setMeta` (an account-id change reads and moves the
  primary pointer with them; the removed-account list is read and written
  with them, so an unreadable list refuses a removal instead of overwriting it).
- `trimChars` / `trimCharsStart` / `trimCharsEnd(value, set)` —
  `packages/core/src/utils/trim-chars.ts` (and `trimTrailingSlashes(value)` in
  `trailing-slash.ts`, built on it). Trim a set of characters (a string, or a
  predicate such as `isWhitespaceChar`) off the ends in linear time. Use them
  instead of `replace(/^[…]+|[…]+$/g, '')`, which is quadratic on a long run of a
  trimmed character followed by something else.
- `addressTokens(text)` / `angleBracketed(text)` —
  `packages/core/src/utils/address-tokens.ts`. Every address-shaped token, and the
  `<…>` part of `Name <addr>`, exactly what `/[\w.+-]+@[\w.-]+/g` and `/<([^>]+)>/`
  return, in linear time. Use them on headers and bodies instead of those regexes.
- `readRegularFile(path, maxBytes?)` / `readRegularFileSync(path, { minBytes, maxBytes })` —
  `packages/core/src/utils/regular-file.ts`. Read a file from one open handle,
  refusing a link, a folder, a pipe or a swapped-in file. The async one answers
  null for "not a plain file" (an extension's files, a calendar the user opened);
  the sync one throws (fixed-path files the app wrote itself). Use them instead of
  `lstat` followed by `readFile`, which is a race.
- `stringifyBounded(value, limit?)` / `messageBytes(value, stopAt?)` / `MAX_MESSAGE_BYTES` —
  `packages/core/src/utils/json-size.ts`. In Electron 44, `JSON.stringify` of one
  ~256 MB string ends the whole main process, uncatchably. Any main-process code
  that stringifies a value a stranger sized (an email record or body, an
  extension's data, a server's or the renderer's answer) measures it first:
  `stringifyBounded` returns the JSON, or `null` without stringifying when it is
  over the limit (64 M characters, measured safe; a lower limit for a log line).
  Never `JSON.stringify(x).slice(…)` to bound a log line — that is the crash.
- `writePrivateFileAtomicSync(file, data)` — `packages/core/src/utils/atomic-file.ts`.
  Replace a small on-disk store whole (write-file-atomic), readable by this user
  only. Use it instead of checking a path and writing it in place.
- `stripHtmlTags(html)` — `packages/core/src/utils/html-text.ts` (renderer:
  `@sarvinbox/core/html-text`). Tags out, text kept as written, entities decoded
  once, script and style dropped. Use it instead of `.replace(/<[^>]+>/g, '')`;
  use `htmlToPlainText` when the text should read as rendered.
- `parseMail(source)` — `packages/core/src/utils/parse-mail.ts`. The ONE parse of
  a message's source, `simpleParser`'s result field for field with its HTML-to-text
  conversion run on `normalizeHtmlStructure` so a hostile body costs linear time:
  never call `simpleParser` or import `htmlparser2` (parse other HTML with
  `@sarv-in/mailguard/html`), or `test/unit/utils/mail-parse-guard.test.ts` fails.
- `LinearStackTokenizer` — `packages/core/src/parser/linear-parser-stack.ts`. Pass
  it as `parser: { Tokenizer: LinearStackTokenizer }` to sanitize-html: its own
  htmlparser2 (12, which reads differently from the 10 `normalizeHtmlStructure`
  models) keeps its open elements in a stack that costs O(1) per operation, so a
  hostile body is linear and every body reads exactly as before.
- `isTrackerImageSrc(src)` — `packages/core/src/utils/tracker-image.ts` (renderer:
  `@sarvinbox/core/tracker-image`). Whether an image src is a known open-tracking
  pixel, in linear time. Use it instead of a tracker regex (the old one's
  `mailgun.*\/o\/` was quadratic on a sender's src).
- `hostIsOrUnder(host, domain)` — `packages/core/src/utils/host-match.ts` (renderer:
  `@sarvinbox/core/host-match`). Whether a host is a domain or a subdomain of it,
  never a substring match.
- `setEmailLabel(storage, emailId, name, on)` — `apps/desktop/electron/services/email-labels.ts`.
  The one way a label (a tag) goes on or off an email; answers `changed`,
  `unchanged` or `missing`. Used by `emails:setLabel` and the Inbox Agent.
- `emailsMatchingRule(storage, rule)` / `emailsFromSender(storage, address)` —
  `apps/desktop/electron/services/filter-matching.ts`. Which stored emails a
  filter rule matches (the Filters page's count and "apply to existing"), and
  a sender's mail by exact address. Use them instead of another scan.
- `revertUserSpamVerdict(deps, row)` — `apps/desktop/electron/services/spam-verdict-actions.ts`.
  Undo of Report spam / Not spam: tag, folder, stored verdict and the sender's
  lists back as they were; refuses while the moved message has no server UID.
- `changeProtection(action, email, body)` / `createConversationGuard({ storage, ownAddresses, nowMs })` —
  `apps/desktop/electron/services/inbox-assistant-change-sets.ts`. Why mail must not be
  hidden (marked read, archived, trashed, moved, reported) without the user ticking it:
  the email's own flags and content, then its sender (VIP) and conversation (the user's
  recent reply, a colleague). A failed lookup protects. Use both for any new path that
  changes mail on the agent's behalf.
- `filterAiVerdict(storage, email)` — `apps/desktop/electron/services/filter-ai-skip.ts`
  (built on core `filterSkipsAI(email, rules)`). Whether a user filter's "Skip AI
  checks" keeps the background AI away from an email: `skip`, `run`, or `unknown`
  when the rules could not be read (neither send nor mark handled). Every path
  that sends an email to the AI or copies an AI verdict onto one asks it first.
- `openFilterEditor(draft)` / `filterDraftFromSender(address)` —
  `apps/desktop/src/utils/filter-draft-bridge.ts`. Open Settings → Filters with a
  pre-filled filter, and the draft for one sender. Use them for any new
  "create a filter from here" entry point.
- `isAllowedArchiveEntry(path, entry)` —
  `apps/desktop/electron/services/extension-archive-rules.mjs`. What may come out of
  an extension archive (allowlisted paths, plain files and the expected folders,
  never links). The installer and the build-time seed both unpack with it.

- `recordAiActions(storage, ids, kind, { auto })` / `forgetAiActions(storage, ids, kind)` —
  `apps/desktop/electron/services/ai-action-record.ts`, over `parseAiActions` /
  `appendAiAction` / `describeAiAction` in `packages/core/src/utils/ai-actions.ts`
  (renderer: `@sarvinbox/core/ai-actions`). The one way to say what the AI did
  to an email (`emails.ai_actions`, the list's AI mark): stamps the row, tells the
  open list, never throws. Background actions are stamped by `logUserAction`
  (source `agent_auto`); Inbox Agent change sets stamp where they apply and undo.
  Any new AI path that changes mail calls it, and takes it back on Undo.
- `errorDiagnostic(error)` — `packages/core/src/utils/error-diagnostic.ts`. What a
  caught failure WAS (`{ name, code?, status? }`) and nothing of what it was
  working on. Use it at any `catch` whose record outlives the request (a saved
  diagnostics object, a log line) instead of keeping or logging `error.message`,
  which can quote query words, mail text or a provider's response body.
  Renderer: `@sarvinbox/core/error-diagnostic`.
- `ipcFailure(context, error, fallback, extra?)` / `ipcFailureAnswer` /
  `publicErrorMessage(error, fallback)` — `apps/desktop/electron/utils/ipc-failure.ts`,
  with `UserFacingError` / `isUserFacingError` / `FAILURE_CODES` in
  `packages/core/src/utils/user-facing-error.ts` (renderer:
  `@sarvinbox/core/user-facing-error`). What a handler's failure tells the
  window (CASA 6.2.1): `{ success: false, error, code? }` with a
  UserFacingError's own sentence, a fixed sentence for a recognised failure
  (network, timeout, refused, certificate, STARTTLS, plaintext, sign-in,
  throttled), or the handler's fixed fallback — never a caught error's message —
  and ONE log line with `errorDiagnostic`. Throw a `UserFacingError` for a
  sentence written for the user; branch in the renderer on `code`, never on the
  text. The IPC sender guard does the same for an exception that escapes a
  handler, and `test/unit/electron/ipc/ipc-error-text-guard.test.ts` fails if a
  handler file sends error text again. `publicFailure(error, fallback)` is the
  same rule without the log line, answering `{ message, code?, source }` for a
  service that words its own result. Codes a classifier never picks
  (`ACCOUNT_UNAVAILABLE`, `ALREADY_IN_PROGRESS`, `CANCELLED`,
  `ATTACHMENT_CONTENT_MISMATCH`, `SECURE_STORAGE_UNAVAILABLE` — the secret
  stores' refusal when this device cannot protect a secret) are set only by
  the code that knows them;
  `TOKEN_DESTINATION_REFUSED` (an OAuth token main would not send to that host)
  is checked before `AUTH_REFUSED`, which also covers an SMTP sign-in refusal
  (EAUTH, 535) but never a transient OAuth refresh failure. A renderer file
  that needs only the class imports `@sarvinbox/core/user-facing-error`; the
  class is recognised by a `Symbol.for` brand, so two bundled copies agree.
- `outboxSendFailure(result)` (`apps/desktop/electron/ipc/smtp-handlers.ts`) /
  `failedActionText(op)` (`apps/desktop/electron/ipc/queue-handlers.ts`). What
  an Outbox row and a failed server action may say (CASA 6.2.1): a fixed
  sentence from the send's `cause` (`SendResult.cause`) or the server's reply
  CODE, never its reply, the command sent or a recipient. `OutgoingMimeError`
  is a `UserFacingError`; the send queue stores `SEND_ATTEMPT_FAILED_MESSAGE` /
  `SENT_COPY_PENDING_MESSAGE`, never a thrown error's text. Rows stored before
  1.5.4 keep their old text until retried or discarded.
- `urlSchemeForLog(url)` / `setFieldNamesForLog(value)` / `fieldSizesForLog(value)` /
  `valueShapeForLog(value)` — `packages/core/src/utils/log-text.ts` (renderer:
  `@sarvinbox/core/log-text`). What a log line may say about a URL from mail (its
  scheme), a query or options object (the names of its set fields, or of its
  fields with their sizes) and any value (its type and size), never the text
  itself.
- `failedAuthentication(authStatus)` — `packages/core/src/utils/failed-authentication.ts`.
  Whether a stored message (`emails.auth_status`) failed sender authentication, by
  mailguard's one rule; no verdict is not a failure. Ask it before learning anything
  about a person (a name, a phone number) from their mail.
- `readOwnAddresses()` / `readOwnAddressNames()` — `apps/desktop/electron/services/accounts-registry.ts`.
  Every configured account's addresses, and the name each one's contact should carry;
  both THROW when the registry cannot be read. Mail never names an own address: every
  `new SQLiteStorage` in main passes `ownAddresses: readOwnAddresses`, and
  `repairOwnContactNames` (`own-contact-names.ts`) sets the user's own name. A name the
  user types for a contact is `displayName`, which wins over `name` everywhere it shows.
- `captureLogs(controls)` — `packages/core/src/test-support/log-capture.ts`. Every
  logger line AND raw `console.*` call a test's code makes, as app.log would get
  it. Use it for a sentinel test that mail or typed text never reaches the log.
- `heavyTestTimeout(localCoverageMs)` — `packages/core/src/test-support/heavy-test-timeout.ts`.
  The time limit for a test whose work grows with its input (whole bodies, a
  corpus, a build): its local `pnpm test:coverage` time x25, never under
  vitest's 5 s, because CI runs such tests many times slower and a timeout there
  is a red build with nothing wrong. Room for a slow runner, never a bound on the
  work: prove complexity with sizes and counts, not the clock.
- `parseLLMJsonArray(raw)` / `salvageDiagnosticsSummary(d)` —
  `packages/core/src/agent/llm-json-array.ts` (agent barrel). The categorizers' three-pass parse
  of a model's JSON array, and a log summary of how it went that quotes nothing.
- `sarvReputationOrigin(url)` / `allowedSarvReputationOrigin()` /
  `matchReputationOrigin(url, allowed)` / `describeEndpointOrigin(url)` —
  `packages/core/src/oauth/token-destinations.ts` (renderer:
  `@sarvinbox/core/token-destinations`). The one origin a Sarv token may go to for
  reputation lookups (exact host, no userinfo, path, query or other port; none at
  all until the service runs), the same rule against an origin main reported (the
  renderer's registry never sees a dev override), and an endpoint's origin alone
  for a log line. Use the same pattern, checked in main before any token is read,
  for any new Sarv-token destination.
- `onSarvBaseUrlChanged(listener)` — `packages/core/src/oauth/providers.ts`. Called
  after `setSarvBaseUrl` re-points the Sarv registry; anything that captured a
  Sarv address when it was built rebuilds on it.
- `failureCause(error)` — `packages/core/src/utils/error-diagnostic.ts` (renderer:
  `@sarvinbox/core/error-diagnostic`). One word for a failure in a log line or
  note: its code, Chromium's `net::ERR_*` name, its HTTP status, or its class.
- `bareHttpOrigin(value)` / `isBareOrigin(url)` — `packages/core/src/utils/bare-origin.ts`.
  An http(s) address that is an origin and nothing else (no userinfo, path, query
  or fragment). The Sarv reputation rule and the scanner origin are built on it;
  use it for any setting that must name a service origin.
- `stageChangeSet` / `applyChangeSet` / `undoChangeSet` —
  `apps/desktop/electron/services/inbox-assistant-change-sets.ts`. The one way the
  Inbox Agent changes mail: a frozen set of messages it was shown, applied on the
  user's approval (or within the "Approve for me" cap), each row at most once,
  protected rows only when ticked, Undo only for rows still as the set left them.
  A new agent write tool stages through it; never call a mail action from a tool.
- `accountLogLabel(id, missing?)` / `folderLogLabel(path)` / `labelLogLabel(name)` /
  `categoryLogLabel(slug, system)` / `redactAccountIds(text)` —
  `packages/core/src/utils/log-labels.ts` (renderer: `@sarvinbox/core/log-labels`).
  The stand-ins a log line uses for the account (`acct#1a2b3c4d`), a folder,
  label or AI category the user named: a short stable hash, so lines still
  match and grep. `redactAccountIds` is the backstop the release file logger
  and the crash-report scrubber run over every line.
- `pathForLog(path, { userData, home })` / `redactHomeDir(text, home)` —
  `packages/core/src/utils/log-paths.ts` (Node only); in main, `logPath(path)` /
  `withoutHomeDir(text)` — `apps/desktop/electron/utils/log-path.ts`, rooted at
  this app's data folder and the user's home. A path for a log line without the
  home folder (and the user's name in it).
- `crashReportInstallId()` — `apps/desktop/electron/services/crash-report-pref.ts`.
  The crash reports' user id: a random UUID kept in userData, never anything
  derived from an address.
- `apps/desktop/test/helpers/core-log-helpers.ts` — the REAL core log helpers
  (`errorDiagnostic`, the log labels, `pathForLog`) for a desktop test that mocks
  `@sarvinbox/core` partially. Spread it first in the mock factory; a mock
  without them fails at the first log line the code under test writes.
- `createAssistantHarness()` — `apps/desktop/test/helpers/assistant-harness.ts`.
  The real Inbox Agent end to end for tests (real databases, history store and
  provider call path; scripted network). Use it instead of hand-wiring
  `InboxAssistantServiceDeps` when a test asks the agent a question. The
  evaluation in `apps/desktop/test/eval/assistant/` is built on it; see
  [docs/TESTING.md](docs/TESTING.md), "Inbox Agent evaluation".
- `appJsFlags(extra?)` / `V8_MAX_OLD_SPACE_MB` — `apps/desktop/electron/v8-flags.ts`.
  The app's V8 flags. Chromium passes `--js-flags` to every renderer, the extension
  sandboxes included, so this 2 GB heap cap is also how much an extension can
  take. Use it wherever Electron is launched with `js-flags`, the sandbox-escape
  harness included, so a test runs under the cap that ships.
- `errorBoxText(error, { releaseBundle, fixed })` — `apps/desktop/electron/utils/error-box-text.ts`.
  The text of an error box main shows a person (CASA 6.2.1): in a release
  (`isReleaseBundle()`) always the caller's fixed plain text, never an error's
  message; the message only in a dev build. Log `errorDiagnostic(error)` beside
  it. `calendarFileErrorBox` and `localDataResetErrorBox` are built on it; use
  it for any new `dialog.showErrorBox` about a caught error. An extension's
  start/stop failure follows the same split: `ExtensionHost`'s
  `showErrorDetails` (on only when `!isReleaseBundle()`) shows the extension's
  own text; a release shows `EXTENSION_COULD_NOT_START` /
  `EXTENSION_DID_NOT_STOP` with a `failureCause` code.
- `aiRefusalSentence(reason)` — `apps/desktop/electron/services/ai-provider-config.ts`.
  The fixed sentence for an AI address or saved key main refused, never the
  address. `providerErrorCode(raw)` — `packages/core/src/utils/sarv-api-error.ts`.
  The ONE thing of an AI provider's error body that reaches the window: a known
  code from `FORWARDED_PROVIDER_CODES`, or nothing (the body can quote the
  request). `inboxAgentFailureMessage(error)` —
  `apps/desktop/electron/services/inbox-assistant-failure.ts`. What a failed
  Inbox Agent request says in its answer, activity line and saved run record.
- `MANAGED_APP_SETTING_KEYS` / `isManagedAppSettingKey(key)` —
  `apps/desktop/src/config/managed-app-settings.ts` (pure, main imports it too).
  The ONE list of settings the window keeps in main's store: the renderer's
  settings mirror syncs exactly these, and `appSettings:set` / `delete` refuse
  every other key. Add a key here, never a second list.
- `signOutGrantUnlessInUse(grant, reason)` — `apps/desktop/electron/services/oauth-grant-sign-out.ts`.
  The one way an OAuth sign-in nothing needs is ended (removing a mailbox,
  removing the Sarv AI provider): tokens deleted first, then the grant revoked
  — unless a configured mailbox still uses it, or the THROWING registry read
  fails, which keeps it.
- `AUDITED_SECRET_STORES` / `noteFirstUnseal(log, store, sealed)` —
  `apps/desktop/electron/services/safe-storage-envelope.ts`. One log line the
  first time a run opens each sealed secret store, naming the store and its
  protection, never the secret (CASA 6.7.1). A new store adds its name and calls
  it after opening; `secret-store-first-unseal.test.ts` fails otherwise.
- `bodyFetchFailureFlags(error)` — `apps/desktop/electron/services/body-fetch-answer.ts`,
  read by `isRetryableBodyFetchAnswer` / `mayBeGoneFromServer`
  (`apps/desktop/src/store/body-fetch-failures.ts`). A failed body fetch's
  answer carries `retryable` / `maybeGone` flags main decided where the error
  is, beside a fixed sentence; the window never reads the error's words.
- `prepareMacKeychain(deps)` / `checkMacKeychainState()` — `apps/desktop/electron/services/secure-storage-startup.ts`
  / `macos-keychain-access.ts`. How a Mac launch gets its keychain ready: ask the default keychain's state
  first, with no prompt (the bundled helper's `--check`: status and lock flags only); an OPEN keychain goes
  straight to the safeStorage round trip, which is the real proof; only a locked one, or a check that
  fails, is asked to unlock. An unlock refused while the keychain shows open is not a refusal. Use it for
  any path that needs the keychain before reading a secret (startup, Try again, the access button).
- `isPermanentDeleteSource(folder)` — `apps/desktop/electron/ipc/email-handlers.ts`.
  The one Trash rule `emails:delete` and the bulk delete share: a message is
  deleted forever only from a Trash folder (and with the user's confirmation).

## Prefer a mature library over hand-rolled / regex logic

For any solved, standardized problem — parsing, dates, MIME, email addresses,
sanitization, validation, path/URL handling, normalization, etc. — reach for a
well-maintained third-party library FIRST. Hand-written parsers, manual string
munging, and especially bespoke regex are the LAST resort, used only when nothing
suitable exists in the market (or the only options are unmaintained/abandoned).
Regex in particular is error-prone on real-world input and a common source of
correctness and ReDoS bugs — don't reinvent what a battle-tested package already
handles, including its edge cases.

Before adding a dependency, vet its health: actively maintained (recent
commits/releases, not archived), healthy downloads/stars, stable or rising
trend, and a primary purpose that matches the job. Prefer libraries already in
the stack / same ecosystem for consistency. Keep custom code only for
product-specific logic no library fits — and if you must hand-roll (e.g. a small
security primitive), keep it small, pure, unit-tested, and documented as to why
no library was used.

## UI conventions

- **Every icon-only control must have a tooltip.** Any interactive element whose
  only visible label is an icon (icon buttons, toggles like show/hide password,
  affordances on hover) must show a tooltip naming what it does. Use the shared
  `Tooltip` component (`apps/desktop/src/components/Tooltip.tsx`) — NOT the
  native `title` attribute, which has a slow (~500ms) fixed delay. Keep the
  tooltip delay short (`delayMs={40}`) so it feels instant. Still set
  `aria-label` on the button for accessibility.

## IMAP

- ImapFlow is the only IMAP client (`imapflow-client.ts`); node-imap has been
  removed. Construct via `new ImapFlowClient()`.
- Pooled/worker connections and the primary connection go through the same
  `IIMAPClient` interface; keep new client behavior behind that interface.
