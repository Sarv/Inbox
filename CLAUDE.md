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
  and, once a connect has decided between two, `settleCertificatePin` (below),
  with the throwing `writeBlob`. The renderer's `connectAccountId(accounts,
  email, host)` (store/helpers.ts) is the id a connect runs as — arm with it.
- `createLogBudget()` / `writeExtensionLog(logger, budget, line)` /
  `extensionDebugEnabled()` — `packages/core/src/extensions/runtime/log-budget.ts`.
  How many lines a stranger's code may have the main process write, and the one
  writer for them: capped, budgeted, an extension's info/debug lines only at
  debug level unless `SARV_DEBUG_EXTENSIONS=1` (a development build only; a
  release clears it), and of a warning or an error only
  its class and length in a release (any of them can quote mail the extension was
  given). Use it for any new path from extension code into the logger, which is a
  synchronous write.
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
- `openMessageLink(url)` / `openExternalLink(url)` — `apps/desktop/src/utils/open-external.ts`.
  How the window opens a link, through main's gate above. The first is for a link the
  user clicked in a message (web and `mailto:`): use it in anything new that shows a
  message. The second is for web links only and refuses `mailto:`.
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
- `asBrowserReads(html)` / `browserReadings(html)` —
  `packages/core/src/utils/browser-markup.ts` (renderer:
  `@sarvinbox/core/html-text`). A mail's HTML with `<![CDATA[`, `--!>` and `<!>` written so that htmlparser2 ends
  them where a browser does. Without it the words and links behind such a mark are on the screen and missing for whoever reads the
  HTML. In a drawing (SVG, MathML) a CDATA section is real text: it comes out where
  it is shown and is left out where it is not. Where it is not certain what a mark is,
  the mail is read once for each thing it can be, so its text can stand there up to
  three times: when in doubt, read too much, never hide. Where the parser and a browser
  do not agree on what is a tag (`<svg><style>`, `<title/>`, `</b x="><style>">`), one
  more reading follows, without any rules (`flatReading(html)`,
  `packages/core/src/utils/flat-reading.ts`): everything behind a `>` is words. A rule of
  that kind must leave ordinary mail alone, or its text stands there twice: Outlook on
  the web writes `<style type="text/css" style="display:none;">` into every mail, so a
  `style` attribute there counts only where it can show the sheet. Whoever counts (the spam
  score, the link check) takes the readings one by one (`browserReadings`) and then the
  worst of them, or everything counts twice.
  `htmlToPlainText`, `stripHtmlTags`, `parseMail` and `cleanEmailHtmlForLLM` do it
  themselves; call it on any HTML that goes to a parser some other way, mailguard's
  link and content checks included. Never store or show its result. A text that is
  no HTML (a text/plain mail, a stored `cleanBody`) is not read this way: pass
  `isText` to `stripHtmlTags` or `cleanEmailHtmlForLLM`, or a CDATA section somebody
  only writes about takes the rest of the mail along.
- `startTagsOf(html, name)` — `packages/core/src/utils/browser-markup.ts`. Where each
  start tag of an element begins and ends in a mail's HTML, none in a comment, a value or
  another tag, in one pass. Use it instead of a search for `<img`.
- `addToStartTags(html, name, add)` / `readLink(html, from)` —
  `apps/desktop/src/utils/email-tags.ts`. The one way to add attributes to the tags of a
  mail's HTML before it is shown: without quotes and right behind the tag's name, where
  they end no value and no comment that the "tag" may stand in, and come before the
  sender's own. `readLink` reads a link's address as a browser does (a `>` in a quoted
  value does not end the tag, `href=` in another value is none), in linear time. Never
  write quotes into a mail's HTML with a regex: it once showed a hidden bank link that no
  check had seen.
- `followJump(target)` / `frameLinkToOpen(target)` —
  `apps/desktop/src/components/SandboxedEmailBody.tsx`. What a click in a framed mail
  does. A frame may never navigate itself: in a release the page's `frame-src` stops it
  before main's guards are asked, and the mail is gone (a development run has no such
  policy and does not show it). So every address, `mailto:` and image maps included, gets
  `target=_blank`, and `#place` is scrolled to by `followJump`.
- `parseMail(source)` — `packages/core/src/utils/parse-mail.ts`. The ONE parse of
  a message's source, `simpleParser`'s result field for field with its HTML-to-text
  conversion run on `normalizeHtmlStructure` so a hostile body costs linear time:
  never call `simpleParser` or import `htmlparser2` (parse other HTML with
  `@sarv-in/mailguard/html`), or `test/unit/utils/mail-parse-guard.test.ts` fails.
  A "cid:…" in the WORDS of a message with pictures comes back as `cid&#58;…`, so
  nothing takes it for a picture; the words read the same.
  The text of a table is not `simpleParser`'s either (next entry).
- `htmlToPlainText(html, { keepLinkHrefs })` / `textOfHtmlPart(html)` (for `parseMail`
  alone) — `packages/core/src/utils/html-text.ts`. The text of HTML we receive. Both write
  a table by one rule, `tableSelectors`: rows are lines, cells stand a space apart, and
  rows and cells with nothing to read leave no gap, whether or not the sender left space
  between the tags. Use it for any new converter; html-to-text alone gives
  "ItemPriceLamp12", and its table format lays out as many columns as a `colspan` asks for.
  Mail we SEND has its own rule (a tab between cells, `mailTextPart`). In a test,
  `tableTextProblem` (`packages/core/src/test-support/table-words.ts`) says whether a
  table's text lost, moved or joined a word.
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
  `unchanged`, `missing`, or `filed` when the email lies in the label's folder on
  the server, so the label cannot be taken off (`FILED_LABEL_MESSAGE` says why). Used by `emails:setLabel` and the Inbox Agent.
- `pagesMatchingRule(storage, rule)` / `emailsMatchingRule(storage, rule)` /
  `emailsFromSender(storage, address)` — `apps/desktop/electron/services/filter-matching.ts`.
  The received emails a rule matches, page by page or as ids, without a limit, and a
  sender's mail by exact address. Pass
  `emailsMatchingRule` a `signal` when a newer question may replace this one.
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
- `openFilterEditor(draft)` / `filterDraftFromSender(address, accountId)` —
  `apps/desktop/src/utils/filter-draft-bridge.ts`. Open Settings → Filters with a
  pre-filled filter, and the draft for one sender in that account (`filters:*`
  take the account id as their last argument). Use them for any new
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
- `withoutForeignFacts(facts, address, ownDomains)` / `isSomeoneElsesSignature` /
  `mayNameCompany` / `companyDomainsOf(addresses)` —
  `packages/core/src/contact-enrichment/attribution.ts`. Whose details a
  signature holds: an outside person never gets the user's own company, site or
  number, a company sender no other company's, a free-mail sender a company only
  beside their own address or name, a shared mailbox no person's title or phone.
  Any new code that takes a fact about a person from mail passes a
  `SignatureContext` and asks these. In main, build the context with
  `signatureContextOf` / `readOwnSignatures()` (THROWS when the accounts cannot
  be read) and read the text with `signatureText(row)` —
  `apps/desktop/electron/services/contact-signature.ts`.
- `isPublicMailDomain(domain)` — `packages/core/src/contact-enrichment/public-domains.ts`.
  Whether an address there names a mail provider and not somebody's company, for
  every country a provider is in (yahoo.co.jp, gmx.de). Use it instead of another
  list; add a missing provider there.
- `atSameCompany(address, other)` — `packages/core/src/utils/same-company.ts`.
  Whether two addresses are at one company: the same registered domain, and never
  a public mail provider's. Use it for "colleague" or "internal" instead of
  comparing domains, which made every stranger at gmail.com a colleague.
- `peopleInMail(mail, direction)` / `readMailRoles(db)` —
  `packages/storage-node/src/repositories/mail-people.ts`. Who a stored message counts
  for, each person ONCE, and which folders are Sent and Trash by their role ("Gesendet",
  "INBOX.Sent"), never by a list of names. `roles.isSpam(tags, folderId, messageId)` is
  mail in a Spam folder, with the spam tag, or in Trash after it came there from Spam
  (table `trashed_spam`, which only `judgeRefiledMail` in `contact-recount.ts` writes).
  Such mail makes nobody a contact. Always pass the Message-ID: without it, deleted spam
  reads as ordinary mail.
- `storage.recountContacts({ create, formerKeys })` —
  `packages/storage-node/src/sqlite-storage.ts`, over `tallyMail` / `mailPages`
  (`repositories/contact-recount.ts`: every stored message, a page at a time, with a pause
  between pages). States a contact's totals, so it can run any number of times. Never add
  to a count for mail that may be counted already: `insertEmailBatch` counts what it
  stores, and `watchDepartures` lets it know a message another program moved, or whose
  folder was renumbered, was here before. A row stored without `insertEmailBatch` is
  counted with `storage.countSentCopy(id)`. `watchRefiledMail` / `countRefiledMail` (same
  file) count a sender again when their mail goes into Spam or comes out of it.
  `shared.contact_spam_only` holds who is known from Spam only, per mailbox;
  `SQL_LISTED_CONTACT` (`contact-classification.ts`) is the one condition every list,
  suggestion and enrichment uses, so never select from `contacts` for the user without it.
- `REPAIRS` in `apps/desktop/electron/services/contact-upkeep.ts`. Corrections of
  stored contacts, each run once per account, or whenever its `again` says so.
  Add a new one there (a `mark`, an optional `ready`) instead of a migration that
  reads the mailbox.
- `ACCOUNT_RUN_MARKS` / `ranWithin(key, ms)` / `markRan(key)` —
  `apps/desktop/electron/services/account-run-marks.ts`. When work that is done
  once in a while per account last finished. Put the mark of any new such work in
  this list, so that removing the account forgets it (`forgetAccountRuns`). All of
  them THROW when the core DB cannot be read: unreadable is not "never ran".
- `notifyContactsUpdated()` — `apps/desktop/electron/services/contacts-updated.ts`.
  Tells the window that many contacts changed. For one contact, send its id with
  `sarvinbox:contact-enriched` and the page patches that contact in place.
- `SQL_LISTED_CONTACT` — `packages/storage-node/src/repositories/contact-classification.ts`.
  The condition for a contact people may see (a company row only once mail was
  exchanged with that address). Every list, count and suggestion uses it.
- `holdsDamage(text)` / `isDamagedCopy(stored, original)` —
  `packages/core/src/utils/damaged-text.ts`. Whether header text lost bytes on a
  mail server, and whether one name is the damaged copy of another.
- `refreshContactClassifications()` / `refreshOwnContactNames()` —
  `apps/desktop/electron/services/contact-classification-service.ts`. The first
  reads all mail again, in pieces, and is for a button the user presses; new mail
  is followed by itself. Never call it to show a list.
- `runSteps(steps, { pause, stopped })` — `packages/core/src/utils/event-loop.ts`.
  Runs a generator that yields wherever it may be interrupted, with a turn (or a
  pacer's `rest`) in between. Write a whole-mailbox pass as such a generator in
  storage-node and run it with this.
- `startAgentLearning(userEmail?)` — `apps/desktop/electron/services/agent-learning-run.ts`.
  The ONE run that learns from stored mail (`historySteps`, `senderMemorySteps` in
  agent-repository.ts): each account once a day at most. Call it as often as you
  like; never call the passes themselves. The 'read' rows it writes are the
  denominator of the shares that allow an automatic archive or delete: never
  leave them out.
- `storage.setCacheSize(kb)` — the page cache of an open database. Only
  `sizePageCaches()` in `apps/desktop/electron/shared.ts` calls it: 32 MB for the
  active account, 8 MB for the others.
- `apps/desktop/test/helpers/contact-directory.ts` — `contactDirectory(open)`:
  real mailboxes sharing one real contact directory, for tests of main code that
  works on contacts or on several accounts.
- `createConnectionCheck({ store, api })` — `apps/desktop/src/services/connection-check.ts`.
  The one place that decides WHEN the account on screen is tried again: a wake,
  a network change (tries at 2, 5, 15 and 60 s), a focus, Cmd/Ctrl+R and a
  regular check every two minutes, one try at a time, always against the
  account's own server. A refresh asked for while one runs joins it. What App
  reports late (`startFailed`, `confirmDrop`) names the account it was about, read
  when it began. Whether a try may go out is main's decision. Never add a probe to
  a third party, or a second reconnect timer in a component.
- `bridgeConnectionEvents(engine, accountId)` — `apps/desktop/electron/ipc/sync-handlers.ts`.
  The one place an engine's connection events reach the window, once per engine
  and BEFORE it first dials, whichever path connects it. `imap:*` events only for
  the engine on screen; a refusal (or recovery) of another account goes out as
  `accounts:connectionRefused` with its id. Call it on any new connect path.
- `createSignInHold()` / `signInOf(config)` — `apps/desktop/electron/services/sign-in-hold.ts`.
  Holds back AUTOMATIC attempts with a sign-in the server refused (15 min, x4,
  at most 12 h) until the password or browser sign-in changes or a connect
  succeeds; keeps only a keyed digest, in memory. An attempt the user started is
  never held. Every automatic connect passes `automatic: true` to `imap:connect`.
- `quotaBackoff.networkChanged()` / `forgetTimeout(accountId)` —
  `apps/desktop/electron/services/quota-backoff.ts`. Lift the pause a TIMEOUT
  caused, after a wake or network change (all accounts, with short pauses for the
  next 90 s) or for a try the user started. A pause the server asked for ("too
  many connections") is never lifted.
- `useRefusedAccounts()` / `useActiveSignInRefusal()` — `apps/desktop/src/hooks/useRefusedAccounts.ts`,
  over `refusedAccounts` / `signInRefusalLabel` / `browserSignInOf` in
  `apps/desktop/src/utils/background-security.ts`. Which accounts their server
  refused, and the words for it ("Password rejected", "Sign in again"), the same
  in the switcher, the banners, Settings → Accounts and the status bar.
- `useSignInAgain()` — `apps/desktop/src/hooks/useSignInAgain.ts`. "Sign in again"
  for one mailbox that signs in through the browser: the provider's sign-in,
  refused for a different address, then that mailbox connects. Never offer such an
  account a password form.
- `isNotConnected(status)` — `apps/desktop/src/components/connection-status.ts`.
  Whether the window has no connection ('disconnected' or 'waiting', which means
  the network is down and the app tries again by itself). Use it instead of
  comparing with 'disconnected'.
- `parseSearchText(text)` / `searchTokens(text)` / `searchTerm(key, value)` /
  `searchDay(value)` / `withoutPlaces(text, names)` —
  `apps/desktop/src/utils/search-query.ts`. The one reader and writer of a typed
  search in the window: filters, whole local days, and everything else as text. A
  typed search is never sent to an AI. Build a query with `searchTerm`, which
  quotes a value with spaces, instead of writing `key:value` by hand; the Advanced
  Search form (`components/advanced-search.ts`) is built on them.
- `resolveSearchPlace(storage, query, openFolder)` / `serverSearchFolders(storage, query, range)` /
  `serverSearchWords(query, storage)` / `sharedSearchRange(ranges)` —
  `apps/desktop/electron/services/search-place.ts`. Where a search looks: `in:` and
  `label:` resolved to a folder (by role, then by name), a label or a category, `me`
  resolved to the user's own addresses, and the `SearchRange` that says what was
  really searched. An unknown name matches nothing and is named in `range.unknown`;
  an unreadable account list throws. Use it for any handler that searches from typed
  words, and show `range`, never the folder that was asked for.
- `searchRangeName(state, range)` / `searchRangeOptions(state)` — `apps/desktop/src/store/search-range.ts`. The
  words for a `SearchRange` in the window, as the folder list names it, and the
  choices beside the search box. `searchPlaceKey(state)` (same file) says whether two
  moments show results of the same place; it is part of `mailViewKey`.
- `threadsIn(count)` — `packages/storage-node/src/repositories/email-repository.ts`.
  The condition for "the messages of these conversations". Never wrap `thread_id`
  (`COALESCE(thread_id, id)`) there: it hides the column from its index and every
  page reads the whole mailbox. A query-plan test pins it.
- `buildThreads(emails, { order: 'date' })` — `apps/desktop/src/utils/thread-utils.ts`.
  The rows of a list. `order: 'date'` keeps newest first whatever Smart Prioritize
  says, for lists that are read by date (search results). `flatListOrder(view)` (same
  file) is that order for the list on screen, sections aside: whatever draws the list or
  walks through it (keys, "3 of 40", the next mail) builds its rows with it.
- `useInboxOrder()` / `useListOrder()` / `saveInboxOrder(order)` / `canSortByPriority()` —
  `apps/desktop/src/utils/inbox-order.ts`. "Sort by: Newest / Priority", stored as
  Smart Prioritize in the AI Assist record. Use them for any control that shows or
  changes the order; an unreadable AI Assist record is never written over.
  `useListOrder` is for a mail list on screen: it also loads the lists again when
  another switch (Smart prioritize, AI Assist) changed the order, because the
  database cuts their pages by it.
- `typedSize(value)` — `apps/desktop/src/utils/search-query.ts`. A typed size
  (`10m`, `1.5mb`, `900`) as its number, unit and bytes, or null. Use it instead of
  another size regex.
- `storage.serverMatchedEmailIds(folderId, uids, text)` with
  `SearchQuery.serverMatchIds` — `packages/storage-node/src/repositories/search-repository.ts`.
  Mail a server search matched whose text is not on this computer, and the way to
  list it: the local search takes the server's word for the typed words and still
  checks place, tags, state and dates itself.
- `replyAddresses(message, ownAddresses)` / `answersAnotherDomain(message, addresses)` —
  `packages/core/src/utils/reply-address.ts` (renderer: `@sarvinbox/core/reply-address`).
  Who an answer to a message goes to: every Reply-To address that is not the
  user's own, else the sender; for the user's own sent mail, the people it was
  written to. In the window call it through `replyRecipients`
  (`apps/desktop/src/utils/reply-recipients.ts`), which adds Reply All. Never
  answer `fromAddress` directly. `askedForElsewhere(message, addresses)` names
  those of them the message itself asked for that are not its sender: tell the
  user, and never send there automatically. `answersAnotherDomain` only makes that
  notice stand out; `false` proves nothing (two strangers share gmail.com).
- `ReplyAddressNotice` — `apps/desktop/src/components/ReplyAddressNotice.tsx`. The
  line that says the reply goes to the message's Reply-To and not to its sender.
  Mount it under From in any box or window that answers a message.
- `readRecipients(entries)` — `packages/core/src/smtp/recipients.ts`. Who the
  To/Cc/Bcc entries of an outgoing message name, and the entries that name nobody,
  read by the mail library's own parser. The check before a send, the headers, the
  envelope and the encryption keys all use it. Never decide it with
  `parseAddresses`, whose strict parser stops at an unquoted dot (`J. Doe <j@x.com>`).
- `senderNameFor(address, accountName, fullName)` —
  `packages/core/src/utils/sender-name.ts` (renderer: `@sarvinbox/core/sender-name`).
  The name recipients see beside an address, or null: the account's own name, else
  Full Name for a personal address, never the part before the @. Main asks
  `readSenderName(accountId, address)` (`accounts-registry.ts`), which throws when
  the store cannot be read. The name goes to the mail library as `{ name, address }`;
  the SMTP envelope keeps the bare address.
- `readAccountAliases(accountId)` — `apps/desktop/electron/services/accounts-registry.ts`.
  An account's send-as addresses, as typed (compare lowercased); THROWS when they
  cannot be read. `readOwnAddresses` includes them. The window edits them and mirrors
  them with `saveAccounts`; a row without a list leaves main's alone, so only
  `setAccountIdentities` can empty it. `resolveAccountIdentity()` has them too, for
  every account in `aliases` (best effort) and for this account alone in `sendAs`,
  which is null when they cannot be read.
- `isNoConnectionError(error)` / `neverReachedServer(failure)` —
  `packages/core/src/smtp/smtp-errors.ts`. Whether a failed send proves that no
  connection was made (DNS, refused, no route, connect timeout), so trying again can
  never deliver twice and does not count against the Outbox's limit. Never decide it
  from nodemailer's `command`, which is 'CONN' for a drop after the data too.
- `readRecipientText(text)` / `formatRecipient(name, address)` —
  `apps/desktop/src/utils/recipient-text.ts`. Typed or pasted recipient text as
  people plus what could not be read (`rest`, which stays on screen), and one person
  as a recipient field holds them (quoted when the name needs it; `recipientName`
  reads it back without the quotes). Use them instead of splitting at commas.
- `accountRemovalImpact(accountId)` — `apps/desktop/electron/services/account-removal-impact.ts`.
  What removing an account deletes besides cached mail (unsent messages, those still
  being written, filters, labels, snoozes, follow-ups); throws rather than answering
  zero. Add anything new that belongs to an account and lives only on this computer.
- `notifySendGivenUp()` — `apps/desktop/electron/services/outbox-notice.ts`. The
  system notice for a message the Outbox stopped trying to send, in fixed words.
- `cleanUpLabelFolders(client, hooks?, made?)` — `packages/core/src/imap/label-cleanup.ts`.
  The one way our `Sarv Inbox/<Category>` folders leave a server that uses
  folders: mail that exists only there goes back to the Inbox, extra copies are
  removed, a folder is deleted only when the server says it is empty, and any
  doubt keeps it (`LabelCleanupReport.kept`). `made` (`MadeCopies`) remembers the
  Inbox copies of mail that could not leave its folder yet, so a second run never
  makes them again: pass the same one for one account. Never delete one of these
  folders directly; reached through `operationQueue.removeSarvInboxLabels()`.
- `flattenFolders(folders)` — `packages/core/src/imap/flatten-folders.ts`. A
  `listFolders()` tree as one list, parents before children.
- `headerText(value)` / `preferRawHeader(raw, envelope)` /
  `withHeaderNames(addresses, rawHeader)` — `packages/core/src/imap/envelope-mapper.ts`.
  Text from a mail header, decoded and without control or direction-changing
  characters; the raw header over the server's ENVELOPE, which the Sarv server
  damages (one byte per character); and names taken from the raw header only
  beside the same address. Use them for any header text that is stored or shown.
  `envelope.replyTo` is a LIST; `emails.reply_to` holds all of it, joined ', '.
- `messageIdentity(message)` — same file. What `synthesizedMessageId` is built
  from. Always this, or a message without a Message-ID gets a second id.
- `storage.isHeaderRepairDone()` — `packages/storage-node/src/sqlite-storage.ts`
  (rules in `packages/storage-node/src/header-repair.ts`, run by
  `apps/desktop/electron/services/header-repair.ts`). Whether every subject and
  name this account stored from a damaged ENVELOPE has been read again. Ask it
  before learning a name from stored mail on a repair's behalf; it THROWS when
  the database cannot be read, and false means "not yet". Never write the state
  yourself.
- `groupByFolder(rows)` — `apps/desktop/electron/utils/group-by-folder.ts`. Rows
  with a `folderPath` into per-folder lists, one FETCH per folder.
- `saveCategoryLabelChoice(choice)` / `useCategoryLabelChoice()` —
  `apps/desktop/src/services/category-label-choice.ts`. The mirror-to-mailbox
  setting: stored and sent to main in one step. Never put it in the Settings
  screen's unsaved copy.
- `categoryLabelConfig` — `apps/desktop/electron/services/category-label-config.ts`.
  Main's copy of that setting. A category the user picks by hand asks it too: with
  mirroring off its `CategoryFiling` is `'none'`, which makes no server folder.
- `isMessageGoneError(error)` — `packages/core/src/imap/imap-errors.ts`. The server
  no longer has this message: final for that one message, never a reason to try
  again. Its neighbours in the same batch are still done one by one.
- `waitWithLabel` / `labelSettled` / `labelsDue` —
  `apps/desktop/electron/services/label-mirror-retries.ts`. When a category that
  could not be shown on the mail server is tried again: after 1, 2, 4 … minutes, at
  most an hour. Ask `labelsDue` in any loop that repeats them; a poll that repeated
  every failure sent one missing message 589 times in a day.
- `messageFiles(parsed)` — `packages/core/src/utils/parse-mail.ts`, over `isFilePart` /
  `listedPartName` in `packages/core/src/utils/attachment-parts.ts`. The files the
  reader lists for a parsed message, each with the name it is listed and fetched by.
  The one rule: every part is a file, except a picture, style or font the shown HTML
  draws (by its Content-ID, or from its related group). "inline" alone never hides a
  part, and a message with no page to draw them lists its pictures. A part without a
  name is `Attachment <part number>.<ext>` (`madeUpPartName`), the same in the reader,
  in `fetchAttachment` and in the antivirus list (`unnamedFilePartsOf`). On a
  BODYSTRUCTURE: `fileNamesOfStructure` (the paperclip) and
  `hasUnlistedFile(structure, listed)`. Use them for any list or count of attachments.
- `readSourceFiles(source)` — `packages/core/src/imap/source-files.ts`. Every file a
  message's source carries, as the exact bytes: also what the reader does not list
  (named text parts, pictures of the page, two files of one name), never the message's
  own words. `unreadable` means another program could take the message apart
  differently, `encrypted` that it holds OpenPGP ciphertext: refuse on either. Use it
  before a whole message leaves the app; the bytes are scanned with
  `scanAttachmentForDownload(…, { content })`, which asks the server for nothing.
- `isServerRefusal(error)` — `packages/core/src/imap/imap-errors.ts`. The server
  answered NO or BAD for good: not a dropped line, a timeout, throttling, a sign-in or
  a "not now". `fetchHeaderMessages(folder, uids, { throwOnFailure: true })` throws
  such an error as it came and a deferred error for everything else, so an empty map
  means only that the server has none of the messages. Use it wherever "nothing
  there" is remembered.
- `EMPTY_BODY` / `hasNothingToRead(text, html?)` — `packages/core/src/utils/empty-body.ts`
  (renderer: `@sarvinbox/core/empty-body`), and `emails.body_empty`
  (`EmailRecord.bodyEmpty`). A message that was read and has no text, which is the
  opposite of one not downloaded yet (`rawBody` ''). Store that state, never the
  source and never ''. Ask with the text AND the HTML: a blank text part beside a full
  page is common. A check for "not downloaded" asks `!bodyEmpty` too. To put a
  download into a copy of the message, spread `bodyFieldsOf(body)` (same file), never
  the fields one by one. In the renderer ask `hasNoText(email)`
  (`email-detail/utils.ts`) before showing "could not be loaded".
- `emails.auto_reply` (`EmailRecord.autoReply`) — true for mail a program sent
  (Auto-Submitted, `Precedence: auto_reply`, an empty Return-Path, mailer-daemon,
  postmaster), false when the headers say a person did, NULL when nobody can say (mail
  stored before migration v109, mail that wants no automatic answer). NULL is not false:
  such mail may get a draft, never an answer that leaves by itself.
  `isBounceAddress(email)` in `role-address.ts` is the address half.
- `looksLikeMessageSource(text)` — `packages/core/src/utils/message-source.ts`.
  Whether a stored body is really a raw message: header block, blank line, body.
- `plainTextToHtml(text)` / `linkPieces(text, budget?)` / `textToInlineHtml(text, budget?)` —
  `packages/core/src/utils/plain-text-html.ts` (renderer:
  `@sarvinbox/core/plain-text-html`). Plain text as safe HTML with its own lines and
  its http, https and mailto addresses as links (linkify-it, bounded per message).
  Never hand mail text to an HTML renderer as it is. In React use `PlainTextBody`
  (`apps/desktop/src/components/email-detail/PlainTextBody.tsx`), whose links open
  through the external link gate.
- `hideSignatures(root)` / `signatureElements(root)` / `hasVisibleContent(root, hidden?)` —
  `packages/core/src/utils/signature-hiding.ts` (renderer:
  `@sarvinbox/core/signature-hiding`). Takes the signatures out of a parsed message
  and changes nothing when no readable text would be left (an Outlook reply whose
  whole body sits in the signature element). Works on a browser DOM or linkedom.
- `withoutQuotedText(text)` / `textRunsOf(text)` —
  `apps/desktop/src/components/email-detail/plain-text-quotes.ts`. What of a
  plain-text reply is the sender's own and what is quoted. Answers below and between
  the quotes are the sender's.
- `textOfTextPart(text)` — `packages/core/src/utils/html-text.ts`, and
  `previewText(cleanBody, maxChars)` —
  `apps/desktop/src/components/email-list/snippet-text.ts`. A text part that is really
  an HTML page, as text; and the one preview line of a list row, never markup.
- `loadMessageSource(emailId, accountId?)` / `saveMessageSource(deps, emailId, accountId?)` —
  `apps/desktop/electron/services/message-source-file.ts`, reached from the window with
  `saveMessage(emailId, accountId)` (`apps/desktop/src/utils/save-message.ts`). A
  message's real source from the account that owns it, and the one way it becomes an
  .eml: the bytes of every file inside go through the attachment scan
  (`scanMessageSource`), then `writeProtectedAttachment`. Never rebuild a source from the stored text.
- `recheckStoredBodies(storage, engine, stopped)` —
  `apps/desktop/electron/services/stored-body-recheck.ts` (rows and progress in
  `packages/storage-node/src/repositories/stored-body-recheck.ts`). The one-time second
  look at mail an older version stored, newest first, resumable, run by the body
  re-heal tick. Silence is judged per folder, and a failure of the connection counts
  as nothing. It never clears the body of a message without a server UID, which is
  that message's only copy.
- `filterFindings(email)` — `apps/desktop/src/utils/email-security.ts`. The spam
  filter's stored score and reasons as a warning may use them: none once the user said
  Not spam. Spread it on anything that warns from `spamScore`.
- `isBackgroundAIAllowed()` — `apps/desktop/electron/services/agent-config-store.ts`.
  The one question every background AI path in main asks before it sends
  anything: the AI Assist switch from main's own copy, and an unreadable one is
  off. What the user starts (the Inbox Agent, Polish, a summary)
  never asks it. In the renderer the same question is `isAIAssistEnabled()`.
- `syncAIStateToMain(aiAssistOn, isCurrent)` — `apps/desktop/src/services/ai-state-sync.ts`.
  Hands main the AI provider at launch, after a reconnect and when AI Assist is
  switched. Off never means "no provider". Its companion
  `pushAgentSettingsNotReady()` (`agent-settings.ts`) says "the window is still
  starting": main sends nothing and closes no mail as "AI off" until
  `pushAgentSettingsToBackend` follows. Never push `enabled: false` for that.
- `isAutomatedSender(address, twoWay)` / `isMalformedSender(address)` /
  `isAddressedTo(header, own)` — `packages/core/src/utils/automated-sender.ts`.
  The one robot check for "Needs response" and drafted replies (`mail.` counts
  only in front of a registrable domain; somebody the user has written to is a
  person, except no-reply mailboxes), and whether a To or Cc header names the
  user by whole address, plus-tags included. `isRoleAddress` (role-address.ts)
  is for contacts and stored data; do not mix the two.
- `mailboxIdentity(storage, profile?)` — `apps/desktop/electron/services/mailbox-identity.ts`.
  Who the user is in ONE account: its address, name and every address it
  receives mail at. An empty address means "not known", and nothing may be
  decided from it. `addresses` has its send-as aliases; `aliasesKnown: false`
  means they could not be read, so mail that names none of them may be the user's.
- `encodeAiVerdict(slugs, looksLikeSpam)` / `aiThinksSpam(raw)` —
  `packages/core/src/utils/ai-categories.ts`. The model's spam opinion, kept
  beside its categories in `emails.ai_categories`. It never tags, moves or
  labels mail; only the security filter (`spamByFilter`) does. The window asks
  `agent.getAiSpamOpinion(id, accountId)` for it.
- `activeAccountEmail(state)` — `apps/desktop/src/utils/active-account-email.ts`.
  The address of the account on screen, or ''. Use it for whatever main is told
  as "the user's address", never `profileEmail` from Settings.
- `isChromiumNetError(error)` — `packages/core/src/utils/error-diagnostic.ts`.
  Whether a request made with Electron's `net.fetch` (`chromiumFetch`) failed in
  Chromium's network stack (`net::ERR_…`): offline, asleep, a refused
  certificate. Such an error has no `code`, so checks for Node's socket codes
  miss it. `classifyAIError` answers `network` for it, and for a sign-in that
  could not be renewed now. It reads who refused from the error's `provider`.
- `undoAgentAction(storage, email, action)` / `isUndoableAgentAction(type)` —
  `apps/desktop/electron/services/agent-action-undo.ts`. The one way an automatic
  action from the AI Activity log is taken back: through the queued mail
  actions, in the email's own mailbox, or a `UserFacingError` with nothing
  changed. An action logged with `TEST_MODE_ACTION` never left this computer,
  and neither does its undo.
- `apps/desktop/test/helpers/pipeline-harness.ts` — the real sorting pipeline
  with two real account databases and a scripted provider (`launch`, `deliver`,
  `pollTick`, `h.failWith`, `h.verdicts`; `netError(name)` for a Chromium
  failure, `h.signIn` for a provider used through a sign-in, `h.suspended` for a
  sleeping computer, `h.onRequest` to act while the provider thinks). Use it for
  a test of what the background AI does with an email.
- `OperationQueue.hold(operations, holdMs)` / `cancelHeld(ids)` / `attachStorage(storage)` —
  `packages/core/src/imap/operation-queue.ts`. Server changes the user can still
  take back: written to `pending_operations` at once with a "not before" time, so
  they survive a quit and an account that never connected, and sent when it has
  passed. `cancelHeld` answers which rows really were taken back; the others are
  already on their way. The queue accepts actions from `attachStorage` on (a
  database is enough), not only from `initialize`. It runs strictly in the order
  of the row ids, also across a restart, a repeat and a retry by hand: an action
  waits while an earlier one on the same message (same number, or same
  Message-ID in another folder) has to be repeated.
- `rememberHeldChange(change)` / `undoHeldChange(undoId)` / `UNDO_WINDOW_MS` —
  `apps/desktop/electron/services/held-mail-change.ts`. The Undo of a change made
  with `hold`: cancels the queue rows first and puts back only the rows whose
  server change was really cancelled; `settle` runs once the user kept it, and only
  for rows still where the change put them. Pass the `operation` with each row, so a
  row that cannot be put back is told to the server again. Use it for any new action
  with an Undo; never a timer in the window.
- `storeThenFile(queue, operation, file)` / `waitsForServer(storage, email)` /
  `withdrawDeleteForever(storage, queue, email, folderPath)` — same file. Write a server
  change down, then make it here, and take it back when the second half fails; whether
  an earlier change of an email still waits; and the end of a waiting "delete forever"
  because the user moves the email out of Trash. A row without a server number is moved
  by queueing the change by Message-ID with `storeThenFile`, never here only.
- `listedFolderId(state)` — `apps/desktop/src/store/listed-folder.ts`. The folder whose
  mail the list on screen shows: the one a search is limited to while one is showing,
  not the folder still selected behind it. Ask it, never `selectedFolderId`, for what an
  action in the list may take. For "is this list Trash / Spam?" use `listedFolderOf` (below).
- `refileGroup(storage, items, dest, enqueue, hooks)` / `serverTargets(items)` —
  `apps/desktop/electron/services/refile-messages.ts`. Move messages of ONE folder
  here and on the server so the two agree: rows first (their server number
  dropped), then the queue, connected or not; a refused move puts the rows back.
  The bulk actions and "apply to existing" both use it.
- `ownAndColleagues(ownAddresses)` — `apps/desktop/electron/services/colleagues.ts`.
  Whether an address is the user's own or a colleague's (same company domain,
  never a public mail provider's). Pass `readOwnAddresses()`, which throws.
- `reportedSenders(emails, ownAddresses)` / `ownMailAmong(emails, folders, ownAddresses)` /
  `blockSender(storage, address, ownAddresses)` / `settleSenders(...)` —
  `apps/desktop/electron/services/spam-verdict-actions.ts`. What a spam report does:
  the user's own mail is not filed as spam, only the outside sender who started
  the conversation is blocked, an own address never, and a blocked sender is no
  longer trusted. Every path that reports or blocks goes through them.
- `filtersActOn(email, folder, members)` / `rulesWithoutText(rules)` / `readsBody(rule)` /
  `storedEmailMatches(email, rule)` — `packages/core/src/utils/filters.ts`. Which mail
  filters touch (received mail: never Sent, Drafts, Trash, Spam or Outbox), which rules
  can be decided while an email's text is not there, and whether a rule matches a
  stored email. An 'all' rule with a Body condition cannot be decided without text; an
  'any' rule is decided by its other conditions. `filterSkipsAI` does not use them: its
  promise to keep the AI away counts Body conditions as before.
- `selectedAccountIdsOf(threads, selectedThreadIds, activeAccountId)` —
  `apps/desktop/src/components/email-list/selection-accounts.ts`. The accounts the
  ticked conversations belong to; a folder action needs exactly one.
- `openMailActionAccount(dir, name, extraFolders?)` —
  `apps/desktop/test/helpers/mail-action-harness.ts`. One account as the mail actions
  see it, for tests: a real database, the real durable queue and a fake server with the
  same mail, with `connect()`, `restart()` and `reconcile(path)` (the sync's comparison
  of one folder). Use it to test that an action reaches the server offline and after a
  quit.
- `findMeetingLink(...texts)` — `packages/core/src/utils/meeting-link.ts` (renderer:
  `@sarvinbox/core/meeting-link`). The first link to JOIN a known online meeting
  (Meet, Zoom, Teams, Webex, Zoho Meeting, GoTo, Jitsi) in a place, notes or a
  calendar property: https, exact host, a joining page, never a sign-up or help
  page; a link behind Safe Links or google.com/url is known by its destination
  and opened as written. Add a service to `MEETING_SERVICES`, never match a host by
  hand. `conferenceTexts(component)` (`apps/desktop/src/utils/calendar-meeting-link.ts`)
  gives the calendar properties such a link can be in. Show it with
  `JoinMeetingButton`, which opens it through main's link gate.
- `currentTimeZoneName(zone)` / `timeZoneNames()` —
  `apps/desktop/src/utils/time-zone-names.ts`. A zone's current name (Asia/Kolkata, where
  the system may still say Asia/Calcutta) and every zone by that name. Use them, in main
  too, for any zone that is shown or mailed; `TimeZoneInput` is the field to choose one.
  `timeInOtherZone(ms, zone, ownZone)` (`apps/desktop/src/utils/local-calendar.ts`) is a
  time on another clock, or null when that reads the same as the user's.
  `findTimeZones(typed)` / `timeZoneCity(zone)` / `isUsableTimeZone(zone)` (same file):
  what somebody typed for a place, as zones: none, one, or several to ask about.
- `CalendarDrawer` — `apps/desktop/src/components/calendar/CalendarDrawer.tsx`. The
  calendar's side panel (heading, focus kept inside and given back, Escape,
  covered by a second panel). The event view and the editor are built on it.
- `personalFields(event)` — `apps/desktop/electron/services/local-calendar-service.ts`.
  What of a meeting is the user's (reminder, "Show as busy", private notes) and
  not the organizer's. Any write of an organizer's update takes them from the
  saved event first.
- `readCalendarFile(text, calendarId, now, zone)` — `apps/desktop/electron/services/local-calendar-ics.ts`.
  A calendar FILE: the series that can be read and the ones left out, with title,
  date and a fixed reason. An invitation is read by the strict
  `parseLocalCalendarIcs`, all or nothing. `skippedCalendarEntry(event, reason)` is
  one line of the list of what was left out. `MAX_CALENDAR_FILE_BYTES` / `CALENDAR_FILE_TOO_LARGE`
  (`apps/desktop/src/utils/local-calendar.ts`) are the one size limit and its sentence.
- `calendarRefusal(code, message)` / `calendarRefusalCode(error)` —
  `apps/desktop/electron/services/local-calendar-refusals.ts`. Why an invitation or
  event was not read: a sentence for the user and a fixed code for app.log. A new
  rule that refuses calendar data throws through it, so the log can say which one.
  The calendar mail queue tries an email again after any other error, so a refusal
  that will be the same next time needs a code in `FINAL_REFUSALS`
  (`local-calendar-invitations.ts`).
- `meetingsAt(series, starts, budget)` / `meetingsWithin(series, windows, budget)` —
  `apps/desktop/electron/services/local-calendar-recurrence.ts`. Which starts are
  meetings of a series, all looked up in one walk. A stranger chooses the rule and
  how many meetings an invitation names, and one walk for each of them froze the
  app for minutes: never call `expandLocalEvent` in a loop over an email's dates,
  and hand on the email's one `budget`. `MAX_CHANGED_MEETINGS`
  (`local-calendar-model.ts`) is how many dates of a series may be left out or changed.
- `messagesFor(action, rows, view, openId?)` / `mailViewOf(state)` / `entryEmailId(thread, view)` —
  `apps/desktop/src/components/email-list/bulk-selection.ts`. The ONE answer to "which
  messages of this conversation does an action touch", per view (Trash, Spam, Drafts,
  a folder, or a view of every folder), for the list, its bar, the keys and the reader;
  an open draft is the only target of a delete, move or copy. `entryEmailId` is the
  message a row opens on. `leftoversOf(rows, takenIds, view)` is what to hide after an
  action: the rest of a conversation, or nothing while the view still lists it. An empty answer means "nothing to do here": show
  `nothingToActOn(action, view)`, never fall back to other messages. Add a new action to
  `MessageAction` and to the table in `message-targets.test.ts`.
- `tickedScope()` / `rowScope(thread)` / `openScope()` / `keyScope()` with
  `removeConversations(action, scope)` / `fileConversations(mode, scope, folderId)` /
  `scopeIds(action, scope)` — `apps/desktop/src/store/conversation-actions.ts`. What a
  button or key was used on, and the one path that deletes, archives, reports, moves or
  copies it and then stands on the next conversation (nothing moves while a confirmation
  is open). A new control for a conversation takes a scope; never collect ids by hand.
- `useSelectionStore` / `toggleTick` / `setAllTicks` / `clearTicks` / `navigableThreads()` —
  `apps/desktop/src/store/selection-store.ts`. The ticked rows and the rows on screen, in
  one place the keys can see. Ticks count only in the view they were made in
  (`mailViewKey`). `hideLeftovers(ids)` hides what an archive leaves behind (your Sent
  copy) until the list is read again.
- `nextConversation(threads, removed, anchorId?, { forwardOnly })` —
  `apps/desktop/src/utils/next-conversation.ts`. Where the user stands after
  conversations left the list. A conversation counts as gone once one of its messages is.
- `showActionNotice(text)` — `apps/desktop/src/store/action-notice.ts`. One fixed sentence
  at the bottom of the window (role `status`) when a key or button did nothing. Never put
  anything from a message in it.
- `openAnswerPopup(mode, email)` — `apps/desktop/src/store/popup-answer.ts`. Open a reply
  or forward in its own window: loads the whole message and its attachment names first,
  sets the account the message is in, opens nothing when that fails or the user has moved
  on. Use it instead of `openCompose('forward' | 'reply' | 'replyAll', …)`.
- `isWindowCovered()` / `isInsideOverlay(target)` / `composerAround(target)` /
  `isPressedByEnter(target)` — `apps/desktop/src/utils/keyboard-scope.ts`. Whose key is it:
  ask before any window-wide shortcut acts. A new dialog needs `role="dialog"` and
  `aria-modal="true"`; that is what switches the mail keys off behind it.
- `useEscapeToClose(open, onClose)` — `apps/desktop/src/hooks/useEscapeToClose.ts`. Escape
  closes this popup and nothing behind it, wherever the focus is; a warning or a question
  over the popup has the key first (`isModalAlertOpen()` / `isConfirmDialogOpen()`,
  `apps/desktop/src/utils/modal-alert.ts`: ask them in any other Escape handler). Use it for any menu or popover instead of an `onKeyDown` on
  the menu, which only hears the key while the focus is inside. An account dropdown
  passes `onEscape` to `AccountSelectorTrigger`.
- `findShortcut(event)` / `displayKey(key)` / `gotoKeyHints(key)` —
  `apps/desktop/src/config/keyboard-shortcuts.ts`. Which shortcut a key press is, from the
  user's effective keys, how a key is shown (`Shift+M`), and how a "Go To" key can be
  pressed. Use them for any hint or key match instead of comparing `event.key`.
- `createMailWindow(messages)` / `mail(id, threadId, tags)` —
  `apps/desktop/test/helpers/mail-window.ts`. A small mailbox behind `window.electronAPI`
  for tests that run the real store, list, keys and reader against it; `where()` answers
  which folder each message is in now.
- `useComposerKeys(options)` — `apps/desktop/src/hooks/useComposerKeys.ts`. The
  keyboard of ONE composer (Cmd/Ctrl+Enter, Cc, Bcc, Escape) and its only way to
  send: several composers can be on screen, so a key acts only when the cursor is
  inside this one's `rootRef`. The Send button calls the `send` it returns.
  `beforeSend` is what must be settled first (OpenPGP keys); the message sent is
  the one on screen when it answers. `focusField`, `focusEditor` and
  `focusEditorIfFree`, which it also returns, move the cursor only within this
  composer; the last leaves it where the user has put it. A composer's root carries
  `data-composer`. Never add a `document` key listener or a
  `document.querySelector('.ProseMirror')` to a composer.
- `usePgpCompose().settled()` with `PgpSendWait` — `apps/desktop/src/hooks/usePgpCompose.ts`,
  `apps/desktop/src/components/PgpSendWait.tsx`. Send waits here while a message may have to
  be encrypted and nothing says yet whether it can (`PgpComposeState.unsettled`);
  time running out, or a lookup that failed, only asks. `meantEncrypted` means:
  write no plain copy of it. Every composer passes `settled` as `beforeSend`, shows
  `PgpSendWait`, and puts `useMinimizedSendWait` in its minimized bar.
- `RecipientKeyStatus` `unknown` — `apps/desktop/electron/services/pgp-keyring.ts`
  (`resolveRecipients`). A key lookup that failed, as opposed to `none`, everyone
  allowed was asked and there is no key. Both read the same on screen (CASA 4.1.4),
  but only `none` may let a message go out unencrypted by itself. `retryFailed` asks
  again now instead of after the five minutes a failure is remembered.
- `useComposerInstance(targetId, draft)` — `apps/desktop/src/hooks/useComposerInstance.ts`.
  The React key of an inline composer: one instance per message answered and per
  draft handed over, so one message is never written over another. The popup uses
  `compose.id`.
- `keepUnsentMessage` / `forgetUnsentMessage(composeId, savedRev?)` / `forgetUnsentMessagesOf(accountId)` —
  `apps/desktop/electron/services/compose-journal.ts`, fed by `useUnsentJournal`
  (`apps/desktop/src/hooks/useUnsentJournal.ts`, inside `useDraftAutosave`). The
  journal of messages being written, in the encrypted core DB; an entry that will
  be encrypted is sealed or not kept. An entry leaves only when the message is
  stored for sending, saved as a draft (that revision or later), discarded, or its
  account is removed. Never log anything of an entry.
- `tellAboutUnsent(notice)` / `offerUnsentAgain()` — `apps/desktop/src/store/unsent-messages.ts`.
  Tell the user a message being written is not kept, or have `UnsentDraftRestore`
  look for unsent messages again.
- `restoreUnsentMessage(message)` — `apps/desktop/src/utils/restore-unsent-message.ts`.
  Reopens a journal entry in the composer it was written in; answers what could
  not be brought back, as sentences for the user.
- `quitInOrder(steps)` / `keepMessagesWhenClosing(window)` / `prepareForUpdateRestart()` /
  `endWithoutAsking()` — `apps/desktop/electron/services/shutdown-order.ts`. The one
  order the app ends in: keep open messages, let go of sends held for Undo, close
  the connections, exit, inside a hard limit. Closing a window only does the first.
  Add new shutdown work to a step there, never to another `before-quit` listener.
- `savedDraftHtml(html)` — `apps/desktop/src/utils/saved-draft-content.ts`. Saved
  draft HTML as the editor may show it: sanitized. Use it for any HTML put into a
  composer that did not come from this composer.
- `ComposerImage` / `withHeldPictures(editorHtml)` — `apps/desktop/src/components/composer-image.ts`.
  The editor's pictures. A remote picture of a quote is kept in the message but
  not loaded (`data-remote-src` instead of `src`), because TipTap builds real
  `<img>` elements even for `getHTML()`. Never hand on `editor.getHTML()` without
  `withHeldPictures`: `RichTextEditor` does it for `onChange`.
- `replySubject(subject)` — `apps/desktop/src/utils/reply-subject.ts`. The "Re: …"
  subject of a reply, never doubled. Use it instead of `startsWith('Re:')`.
- `messagesDeleted(ids)` / `onMessagesDeleted(listener)` —
  `apps/desktop/src/store/deleted-drafts.ts`. Tells an open composer that the draft
  it belongs to was deleted, so closing it does not write the draft again. Call the
  first from any new way to delete mail, once per message, and call what it returns
  with how it ended: `true` when the draft is gone for good, `false` when it was
  undone or refused. What had been typed since is thrown away only on `true`; on
  `false` it is offered back as an unsent message.
- `composeMime(options, 'draft')` — `packages/core/src/smtp/outgoing-mime.ts`. The
  message source of a DRAFT, the one place that writes a Bcc header. Everything
  that is sent uses the default purpose, which never does.
- `deleteDraft({ composeId?, messageId?, replacedBy?, threadId?, accountId })` /
  `deleteDraftsForThread(accountId, threadId)` — `apps/desktop/electron/ipc/draft-handlers.ts`.
  Removes a draft here and on the server by the composer that wrote it (`composeId`, also
  one still being saved) or its Message-ID. A thread id only ever means the AI's OWN
  drafts there (`agentDraftKeysForThread`): a draft the user saved goes only when it is
  named. `replacedBy`: the older server copy waits until the newer one is on the server.
  The send path calls it once a message is out; the window does not delete a sent
  message's draft.
- `rememberReplacedDraft` / `draftsReplacedBy` / `awaitedReplacements` / `forgetReplacedBy` —
  `apps/desktop/electron/services/replaced-drafts.ts`. The older draft versions still to be
  deleted on the server, in the account's own database (table `local_replaced_drafts`, made
  on first use, no migration). Reads throw.
- `startWaitingDraftUpload()` / `stopWaitingDraftUpload()` —
  `apps/desktop/electron/services/waiting-draft-upload.ts`. Puts drafts with UID 0 on the
  server once the account is connected (a look every 10 s, longer pauses after a failure).
  An incomplete draft (a file missing, no ciphertext) is never uploaded.
- `electronEventSource(name)` — `apps/desktop/test/helpers/electron-event-source.ts`.
  An emitter for tests that refuses events `electron.d.ts` does not declare for that
  object. Use it for `app`, a window, `autoUpdater` or `powerMonitor`: a listener on
  the wrong object once passed its tests and never ran.
- `compareThreadRank(a, b, priorityFirst)` / `threadRankOf` / `sectionMembership(filter, sections)` /
  `belongsToSection` — `packages/core/src/utils/thread-order.ts` (renderer:
  `@sarvinbox/core/thread-order`). The ONE order of a mail list and the ONE rule for
  which inbox section a conversation is in: used by the SQL (as the same `ORDER BY`),
  by main's merge and by the window. Never sort a page again by another key: a page
  cut in one order and shown in another was the "4:08 PM, 12:10 PM, 3:26 PM" bug.
  Ties are broken by thread id, then account id.
- `unreadInList(messages, folder)` — same file, over `unreadStateOf` / `isShadowedIn` and
  `LISTING_EXCLUDED_FOLDERS` (`packages/core/src/utils/conversation-membership.ts`).
  Whether a conversation has unread, and important unread, mail IN the list of a folder:
  what the read model, the grouped queries, the sections and the Unread filter mean by
  it. In the window `threadUnreadIn(thread, folder)` (`apps/desktop/src/utils/thread-utils.ts`)
  with `inboxListFolder(state)`; `thread.hasUnread` is only the row's bold.
- `findInboxFolder(folders)` — `packages/core/src/config/folder-mapping.ts` (renderer:
  `@sarvinbox/core/folder-mapping`). The account's INBOX, by its whole path or special
  use. Never look for a folder by the name "Inbox": "Archive/Inbox" has it too.
- `inboxScopeOf(state)` / `inboxRequestOf` / `isInboxView` / `inboxListSection` /
  `showsInboxSections` / `sectionDataInScope` / `readInboxPage` —
  `apps/desktop/src/store/inbox-scope.ts`. Which inbox is open (Inbox of the active
  account, All Inboxes, All Email), what to ask main for, and whose rows the loaded
  sections are. Inbox and All Inboxes differ ONLY here. Read `sectionData` through
  `sectionDataInScope`, never bare: section ids are used again by every scope and
  inbox type. Use `isInboxView(state)` instead of testing for the INBOX folder.
- `emailListViewKey(state)` / `isViewOpen(state, view)` — same file. Which list is on
  screen, its accounts included, for a read that must not be written into another one;
  and whether a folder or All Inboxes is open already with nothing over it.
- `openListView` / `refreshListView` / `reopenAllInboxes` / `goToSectionPage` —
  `apps/desktop/src/store/inbox-loader.ts` (store: `refreshInboxView()`). The one
  loader of both inboxes and of every paged list: newest answer wins, a failed read keeps the rows, rows with
  an open Undo stay away, the open conversation keeps its place, nothing is set when
  nothing changed. Something changed behind the inbox: call `refreshInboxView()`.
  Opening a view: `keptSectionsPatch(state, next)` is what its `set()` does with the
  sections of the last visit.
- `beginRemoval(store, ids)` / `readAroundRemovals(store, read)` / `pendingRemovalIds(store)` —
  `apps/desktop/src/store/pending-removals.ts` (`store` is the slice's `get`). Mail taken
  off the lists before main has answered, and reads of a list meanwhile: the read
  leaves it out, and the action learns whether it has to read once more. Any new action
  that takes rows off the screen begins a removal; any new list read runs in
  `readAroundRemovals`.
- `restoreRows(current, original, ids)` — `apps/desktop/src/utils/restore-rows.ts`. Rows put
  back between the neighbours they had.
- `inboxProblemPatch(state, reads)` / `missingAccountsNote(accounts, failedIds, verb)` —
  `apps/desktop/src/store/inbox-scope.ts`, shown by `InboxProblemBar`. What the user is
  told about mail that could not be read. A `null` read is a failure, never an empty list.
- `unifiedSectionPage` / `unifiedSectionCounts` / `unifiedCategoryPage` / `unifiedCategoryCounts` —
  `apps/desktop/electron/services/unified-inbox.ts`. A section (or an AI category) of All Inboxes: every account's own section query, one account at a time,
  merged by `mergeRankedPage` (`electron/utils/thread-page.ts`). `null` when no account
  could be read; otherwise `failedAccountIds` names the missing ones.
- `placeInSections(threads, sections, matches)` — `apps/desktop/src/utils/thread-utils.ts`. Which
  loaded conversation is drawn in which section after a change on screen.
- `readCategoryPage(state, category, page)` — `apps/desktop/src/store/category-view-query.ts`.
  One page of an AI category for whatever view is open; `null` when it could not be read.
- `isStoredOrderChosen()` — `apps/desktop/src/services/agent-settings.ts`. Whether the stored
  priority order is the user's own choice, or the default of an older version.
- `createInboxWindow(accounts, invoke)` — `apps/desktop/test/helpers/inbox-window.ts`. The real
  store and list over real account databases and main's own handlers, for a test about
  what Inbox and All Inboxes show. `world.late` (a promise) holds back the answer of a
  read that has already looked at the mail. `setQuietElectronAPI(spaces)` (`mail-window.ts`) is the
  window API that answers "nothing" for whatever a test does not name.
- `listSection(…)` / `fromSource('read model' | 'grouped query', …)` —
  `packages/storage-node/src/test-support/list-section.ts`. One section from either of its
  two sources: a test of a section's rows or order runs over both.
- `AnchoredMenu` — `apps/desktop/src/components/AnchoredMenu.tsx`. A menu beside
  the button that opens it: drawn over the page (never cut off by the list), kept
  inside the window, closed by Escape or a click elsewhere, focus in and back.
  Put it with its button in one box. `held` while a dialog of its own lies over
  it. Use it for any new menu instead of an absolutely placed `div`. It places
  itself with `placeMenu(anchor, viewport, width, wanted)`
  (`apps/desktop/src/utils/menu-placement.ts`). A menu that is not built on it
  closes with `useClickAway(ref, open, close)` (`apps/desktop/src/hooks/useClickAway.ts`),
  never with a `mousedown` listener of its own, which misses a click in the text
  of a mail (a sandboxed frame): an open menu keeps the mail keys resting. In a
  test, `clickInMailBody()` (`apps/desktop/test/helpers/click-in-mail-body.ts`) is
  that click.
- `isPopupOpen()` — `apps/desktop/src/utils/keyboard-scope.ts`. Whether any
  dialog or menu is on the page, so the mail keys rest. It goes by the role: give
  a new popup `role="dialog"` or `role="menu"`.
- `pagedListOf(state)` — `apps/desktop/src/store/paged-list.ts`. How the list on
  screen is read, one page of conversations with its total: a folder, a label,
  All Email, Starred, Important, Snoozed. `openListView` / `openListPage` /
  `refreshListView` (`store/inbox-loader.ts`) read through it. A new list adds
  itself there; never write a second loader or merge a page by hand.
- `listRowsPatch(state, …)` — `apps/desktop/src/store/list-rows.ts` (kept apart from
  `helpers.ts`, which loads the AI service: do not import that one there). Rows that leave
  or join the list, with the total and the pages moved along. Use it for any
  change of `emails` made by hand.
- `rowOfOpenMail(state)` — `apps/desktop/src/store/list-rows.ts`. The row of the list
  the open mail belongs to, which is highlighted when the mail is closed.
- `removeConversations(action, scope)` / `fileConversations(…)` —
  `apps/desktop/src/store/conversation-actions.ts`. They also untick the ticked
  rows, once they are gone: never clear the ticks beside a call of them.
- `SQLiteStorage.getFolderConversations(path, { limit, offset })` —
  `packages/storage-node/src/sqlite-storage.ts`. One page of a folder in
  conversations, each with its messages in that folder, and the total.
- `attachmentBytesExpression(alias)` —
  `packages/storage-node/src/repositories/body-metrics.ts`. The size of a stored
  email's files, in SQL.
- `folderPathNames(folders)` / `sidebarSystemFolders(folders)` /
  `shouldHideFolder(folder)` / `repeatsSystemFolder(folder, listed)` —
  `apps/desktop/src/config/folder-mapping.ts`. What the sidebar lists and what it
  calls each folder; `folderPathNames` gives every folder a name of its own for a
  list that shows them all, and `folderDisplayName(folder, folders)` names one of
  them (pass the account's folders, or a second Archive reads like the first). Go
  by a folder's role, never by a word in its name.
- `askAndDeleteLabel(label, confirm)` — `apps/desktop/src/utils/delete-label.ts`, over
  `deleteLabelQuestion(name, filters)` (`label-tree.ts`; `null` = the filters could not be
  read, which is not "none"). The one way the window deletes a label: the question names
  the filters that use it, a failure comes back as a sentence, the open label makes way
  for the Inbox. `storage.deleteLabel` is one transaction: the row, the tag on mail
  (kept where a folder, category or flag uses it too) and the action in filters, and a
  filter left without an action is switched off.
- `SearchQuery.tagGroups` — `packages/core/src/types/models.ts`. Tags of which an
  email needs any one per group, beside `tags`, of which it needs all.
- `labelNameProblem(name, folders, categories?)` / `isReservedLabelName(name)` /
  `labelPath(name)` / `renamedLabelName(name, from, to)` —
  `packages/core/src/utils/label-name.ts`. The one rule for what a label may be called
  (labels are tags beside flags, folders and AI categories; the usual names of Trash,
  Spam, Sent and Drafts hide mail on every account), used by the label handlers, a rename
  and the Inbox Agent. For stored labels ask `storage.labelNameProblem(name)`, which also
  knows the labels there are; `createLabel` / `updateLabel` refuse with a
  `UserFacingError`. A rename is one transaction (`LabelRepository.update`): rows, the tag
  on mail, child labels, filters. The window saves a label through the store's
  `saveLabel(id, updates)`. Pass `categoryNames(categories)` (same file): the tags AND the
  shown names of the categories, never the slugs alone. `isReservedLabelName` also knows
  the names of Trash, Spam, Sent, Drafts and Archive in other languages, by imapflow's own
  list (`imapflow/lib/special-use.js`), which is what tells a folder's role on a server
  that announces none.
- `isDeletedOrJunkCopy(tags, folders)` / `deletedOrJunkPaths(folders)` /
  `listingExcludedPaths(folders)` — `packages/core/src/utils/conversation-membership.ts`.
  Which folders are Trash and Spam (and Drafts, Sent) on THIS account, from
  `conversationFoldersOf(folders)` (special use first, then the name); in SQL,
  `conversationFoldersIn(db)` with `ownFoldersExclusion` / `listingExclusion` /
  `threadFolderExclusion` (`thread-sql.ts`; the last one, `conversationFoldersIn` and
  `notSnoozedSql` come from `@sarvinbox/storage-node` for a list main reads by itself).
  Never test for the names "Trash" or "Spam" alone:
  `isExcludedFolderCopy` knows only the standard names.
- `isSnoozedCopy(row)` / `listDateOf(row)` / `SNOOZED_TAG` / `WAS_SNOOZED_TAG` —
  the same file; in SQL `notSnoozedSql(col)` and `listDateSql(alias)`
  (`thread-sql.ts`). Whether a mail is snoozed now, and the date it is LISTED at
  (when it came back, if that is later). Every new list or count of mail uses
  both. A list read through `searchEmails` sets `SearchQuery.listed`; a search
  the user typed does not, and still finds snoozed mail.
- `isReceivedCopy(tags, folders)` — the same file. Whether a message came in
  rather than being the user's own copy in Sent (mail sent to yourself is both,
  and counts as received). With `awakeConversationSql(alias, folders)`
  (`thread-sql.ts`): a conversation sleeps while none of its received mail is awake.
- `storage.snoozeConversation(emailId, until)` / `unsnoozeConversation(emailId)` /
  `wakeAnsweredConversation(newEmailId)` — `packages/storage-node/src/sqlite-storage.ts`.
  What the user snoozes is a conversation: name any one message of it, and all of
  it is written in one step. The window never lists the messages itself; a search
  has only some of them. `snoozeEmail` is for one message (the Inbox Agent).
- `withSnoozeBack(before, tags)` — `apps/desktop/electron/services/snooze-back.ts`.
  What to write when a move is taken back (Undo, or a move the queue refused): the
  database ends the snooze of mail that goes to Trash or Spam, so putting back
  the tags alone loses it. Use it wherever a row's old folder and tags are restored.
- `notExcludedByTagsClause(alias, folders)` / `notInExcludedFolderClause(alias, folders)` /
  `EligibilityOptions.folders` — `packages/storage-node/src/repositories/agent-eligibility.ts`.
  Mail the AI leaves alone. Always pass `conversationFoldersIn(db)`: without it only
  the English folder names are known, and mail in "Papierkorb" goes to the AI.
- `recomputeThreadRow(db, threadId, folders?)` — `packages/storage-node/src/thread-resolver.ts`.
  Puts a conversation's row right from the messages it has: removed when none is
  left, else its first and last message, date and count.
- `listsAllInboxes(state)` / `snoozedAccountIds(state)` / `readSnoozedPage(state, page)` —
  `apps/desktop/src/store/inbox-scope.ts`. Whether the open list holds several
  accounts' mail (All Inboxes, or Snoozed opened from it), and whose snoozed mail
  it shows. Ask `listsAllInboxes`, not `selectedVirtualFolder`, for anything that
  must know whose row it is.
- `notifySnoozeReturned(mails)` — `apps/desktop/electron/services/notification-service.ts`.
  The one notification for mail that came back from a snooze.
- `oncePerFrame(run)` — `apps/desktop/src/utils/once-per-frame.ts`. A handler for
  events that arrive in thousands (every picture of a mail loading, a resize):
  the work runs at most once per frame. Use it for anything that measures or
  writes the layout from such an event.
- `namedAccountOf(email, paneAccountId, activeAccountId)` —
  `apps/desktop/src/utils/pane-account.ts`. The id of the
  account a message in the reader belongs to, always named, also when it is the
  active one. Use it for a call that must not guess (an invitation's answer);
  `messageAccountOf` stays right where "no id" may mean the active account.
- `decodeTextFile(bytes)` — `apps/desktop/src/utils/decode-text-file.ts`. The text
  of a file whose encoding nobody named: BOM, then UTF-8 if it is valid UTF-8,
  else Windows-1252. Use it instead of `new TextDecoder().decode(bytes)` on a
  stranger's file.
- `canRememberSenderImages(message)` — `apps/desktop/src/utils/remote-images.ts`.
  Whether "Always from this sender" may be offered: never for mail in Spam or
  mail that failed its sender check, whose address is somebody else's word.
- `useLabelsOf(accountId?)` / `accountLabels` — `apps/desktop/src/utils/account-labels.ts`.
  The labels (names, colours) of the account a message is in. The store's
  `labels` are the active account's only; use this for any label drawn or
  offered on a mail that All Inboxes may show.
- `readerPlace(state)` / `needsReaderPage(step, walk?)` / `turnReaderPage(step, walk?)` —
  `apps/desktop/src/store/reader-place.ts`. Where the open conversation stands in the list
  it was opened from ("26 of 266", whether there is an older or newer one), counted in
  what that view is paged by; whether a page has to be turned before going on (a section
  of the inbox is finished before the next one, though the next one's rows are loaded);
  and the conversation to open on that page. The toolbar and the keys both use them; do
  not count list rows by hand. The rows they go through are `readerWalk` (below), which
  keep the open mail's place when it has left the list.
- `isOpenInTrash(open, view)` — `apps/desktop/src/components/email-list/bulk-selection.ts`.
  Whether the message open in the reader is one to restore or to delete forever.
  The button, the key and `messagesFor` all ask it, with the view of
  `mailViewOf` / `detachedMailView`; never decide "Delete forever" from the open
  folder or the tags by hand.
- `--destructive-text` (`text-destructive`) — `apps/desktop/src/index.css`. The red
  for WORDS. `--destructive` is the red of a filled button and is unreadable as
  text in the dark theme (`text-colours.test.ts` measures both).
- `MessageDate` / `formatFullDate(timestamp)` —
  `apps/desktop/src/components/email-detail/MessageDate.tsx` and `utils.ts` beside it.
  The date at the head of a message, with the whole date in its tooltip.
- `findSendProblem(message)` / `askBeforeSend(questions)` — `apps/desktop/src/utils/send-check.ts`.
  The one rule for whether a message can be sent (Send button, its menu and
  Cmd/Ctrl+Enter, in every composer), as the sentence the user reads and the field
  to correct; and every question asked before it goes (encrypted words in the
  clear, over 25 MB, a forgotten attachment). A new question goes there, never into
  a composer.
- `useQuotedOriginal(source)` — `apps/desktop/src/hooks/useQuotedOriginal.ts`, over
  `openEncryptedMessage` / `withOpenedBody` (`apps/desktop/src/utils/encrypted-message.ts`).
  The message under a reply or forward as it can be quoted: an encrypted row holds
  only a placeholder, so it is opened again, or says `opening`, `locked`, `failed`.
  Never quote `rawBody` of a message with `pgpStatus` directly, and never put the
  opened text in the store or into an AI prompt.
- `buildReplyQuoteHtml` / `buildForwardQuoteHtml` / `quoteHeader` / `answeredLine` —
  `apps/desktop/src/utils/forward-quote.ts`. The only writers of a quoted message; a
  text mail (`contentType: 'text'`) is quoted as text, never read as HTML.
- `answeredIdOf(message)` / `inReplyToOf(message)` /
  `answersEncryptedConversation(answered, thread)` (hook `useAnswersEncrypted`) —
  `apps/desktop/src/utils/reply-source.ts`. What a reply hands on as the message it
  answers: its Message-ID, or the row id when it has none (the store then looks the row
  up), never the stand-in id of a message sent a moment ago. A row id never goes out as
  In-Reply-To. And whether the conversation it answers is encrypted.
- `newOptimisticSentId` / `isOptimisticSentId` / `newPendingMessageId` / `isPendingMessageId` —
  `apps/desktop/src/utils/optimistic-sent.ts`. The ids of the row shown for a message
  before the server's copy is there. Neither may reach a header or a draft, and
  nothing about such a row can be asked of main: its text is on the row, and its files
  are in `sentFiles` (`JustSent`), which lives as long as the row and is never stored
  or logged. Files that are not known are not "no files": a forward then stops.
- `recipientEntries(field)` / `addressOfEntry(entry)` / `withStoredNames(addresses, names)` —
  `apps/desktop/src/utils/recipient-text.ts`. The people in a To/Cc/Bcc field, split
  outside quotes; and a stored row's addresses with its separate list of names, a
  name only where both lists match. `savedDraftRecipients(draft)`
  (`saved-draft-content.ts`) does it for a draft.
- `showSendNotice(text, { problem, outbox })` — `apps/desktop/src/store/send-notice.ts`.
  What the app says about a message on its way, with a link to the Outbox. Never
  `alert`. `closeOutboxNotices` and `closeSendNoticesOf` (below) take it away again. `formatSendTime(date)` (`utils/time-presets.ts`) words the time.
- `InlineComposerFrame`, `RecipientRow`, `ComposerAttachments`, `SignaturePreview`,
  `QuotedOriginalNotice`, `useDiscardPrompt` — `apps/desktop/src/components/`. The parts
  the reply box, the forward box and the popup share: frame with minimized bar,
  recipient field with its label, file chips, the signature as it will be sent, the
  notice about an original that does not open, and the question before a discard.
- `composerTable` — `apps/desktop/src/components/composer-table.ts`. Tables
  in the composer's editor, kept with their own styles and without an editing UI.
- `pastedPictures(data)` (`components/composer-image.ts`) / `pictureAttachment(file)` /
  `freeName(name, files)` (`utils/compose-attachments.ts`). A pasted picture as an
  attachment with a name of its own.
- `mailTextPart(html)` — `packages/core/src/utils/html-text.ts` (renderer:
  `@sarvinbox/core/html-text`). The text/plain part of a message we send or save, from
  its finished HTML, links kept. `htmlToPlainText` is what the app reads itself.
- `withPicturesAsParts(html, idDomain)` — `packages/core/src/smtp/outgoing-mime.ts`. Every
  `data:` picture of an outgoing message as a part the HTML names (`cid:`), in one pass.
- `gotNoAnswer(failure)` / `isTooLargeError(error)` — `packages/core/src/smtp/smtp-errors.ts`.
  Whether a failed send means the server fell silent rather than answered no, so that
  the message can go as soon as another one gets through; and whether the server
  refused a message for its size.
- `serverSizeListener(onLimit)` / `leastMessageBytes(message)` / `tooLargeMessage(limit)` —
  `packages/core/src/smtp/message-size.ts`. The server's SIZE limit, read from the
  greeting, and the check against it before a message is queued. Nothing else the
  listener is given may be logged.
- `SendQueue.discard(id)` — `packages/core/src/smtp/send-queue.ts`. Throw a message out of
  the Outbox: false when it is being transmitted. Never delete a pending row directly.
- `SendQueue.windowGone()`, called for every open outbox by `noteOutboxWindowGone()`
  (`apps/desktop/electron/services/outbox-service.ts`) when the window closes. What
  becomes of a send is said on screen while a window waits for its commit, and through
  the system (`outbox-notice.ts`) once none does: the commit answered `queued` or
  `deferred`, the window was closed, or the app was started again.
- `QueuedSendDetails.onlyTo` — `packages/core/src/types/smtp.ts`. The row is a late copy
  for the recipients the server refused. Nothing that belongs to a send but the delivery
  itself is done for it again (Sent copy, drafts, reminder, `\Answered`).
- `SyncEngine.markAnswered(folderPath, uid, 'replied' | 'forwarded')` —
  `packages/core/src/imap/operation-queue.ts`. `\Answered` / `$Forwarded` on the original,
  durable; a server that refuses it is not reported, as the user never asked for it.
- `isNoSuchHost(host)` — `apps/desktop/electron/services/pgp-key-lookup.ts`. DNS itself says
  that nothing lives there: an answer to a key lookup, not a failure of it.
- `useUnsentMessages().onOffer` — `apps/desktop/src/store/unsent-messages.ts`. The card with
  unsent messages is up. Any other question at the start waits for it.
- `findMessages(client, messageIds, folders, onFound, serverFolders?, storage?)` / `uidsByMessageId`
  / `isServerMessageId(id)` / `ActionNotPlacedError` —
  `packages/core/src/imap/message-lookup.ts`. Where on the server a message is, by
  Message-ID (exact match on the envelope, never the substring the SEARCH answers with; a
  listing through `fetchMessageIdToUidsMap`, which names every message of an id, not
  through `fetchMessageIdToUidMap`, which names the last one), and the error of an action
  whose message could not be placed (code `MESSAGE_NOT_FOUND`, a fixed sentence). The
  operation queue uses it to follow mail another device moved; use it for any new action
  that may name a stale UID. An id the app made up itself (`<missing-…>`) is not on the
  server: ask `isFindableId(id)` first, which is also yes for a mail that is stored under
  an id of its own because another one has its Message-ID (`isServerMessageId` says no
  to that one). "Gone" is said only when every folder was read,
  the server's own list (`serverFolders`) included; pass it, or mail in a folder made on
  another device counts as gone. A failure that passes on its own is thrown, never
  answered as "not found". Senders repeat Message-IDs, so a hit is not yet the mail meant:
  pass `storage` for an action, and see `leaveOutOtherMail` / `uidsOfStoredMail` (below).
- `isTransientFailure(error)` — `packages/core/src/imap/imap-errors.ts`. "Not now": the line
  dropped, the server asked for a pause, or it has no connection to spare. What was asked is
  asked again later and is no failure. Use it instead of `isConnectionError` alone wherever
  something is given up on; `isServerRefusal(error)` is the other half, a NO or BAD the
  server meant.
- **What `emails.uid` means:** `> 0` the number in the primary folder, `NULL` it was on
  the server and its number is unknown now (moved, or the folder was renumbered), `0` it
  never had one (a local draft or Sent copy) and stays 0. Move SQL sets it with
  `UID_AFTER_MOVE_SQL` (`packages/storage-node/src/repositories/folder-repository.ts`),
  never with a bare `uid = NULL`. Every queue call that has a row passes its id along with
  the UID, so a row without a number is acted on by Message-ID (`serverTargets`,
  `apps/desktop/electron/services/refile-messages.ts`).
- `releaseFolderUids(folderId)` / `rowsAwaitingUid(folderId)` — storage. A folder with a
  new UIDVALIDITY: its rows keep their tags and lose only their numbers until the sync
  has matched them by Message-ID. Never drop folder membership for a re-key.
- `SyncEngine` event `folder-changed` (`setOnFolderChanged` on the message processor and
  the queue) — mail of a folder changed without a sync the window asked for. The sync
  bridge sends it as `folders:updated` with `folderPath`, which reloads the open list.
- `SyncEngine.planPool(poolConfig)` — tell the engine its pool before the first connect, so
  an account whose server was down at start still opens the pool (and loads its saved
  actions) when the server is back.
- `SyncOutcome` / `leftMailOut(answer)` — `packages/core/src/imap/sync-engine.ts` and
  `apps/desktop/src/store/slices/sync-slice.ts`. A sync can succeed and still have left
  mail out: a batch, a gap in older mail, or a whole folder (`complete: false`, answered as
  `incomplete: true`); that is "Sync issue", never "Live". A folder or message the server
  refuses for good does not count, or the notice would never go (the Inbox always counts).
  A new sync path reports a failed folder through `noteFolderFailed`.
- `SyncEngine.serverKeepsCategories(saved?)` — whether this account's server has a place
  for categories. Ask it before a category write; where it answers no, the choice is kept
  in this app only (`local-only`), not refused. `saved` is `savedImapServer(accountId)`
  (`accounts-registry.ts`), the server the account was saved with: without it an account
  that has not connected yet in this run is refused.
- `createEvent.emailSentCopy(email, folder)` (`email:sent-copy`) —
  `packages/core/src/pipeline/event-bus.ts`. A copy of mail the user sent was stored. It
  carries no body, and names the folder "Sent" where the server uses another word.
  Extensions that listen to `email:synced` get it; main's own consumers of new mail do
  not, so no notification, rule or AI run starts for it. Emit it for any new path that
  stores sent mail.
- `LateSentCopies` — `apps/desktop/electron/services/late-sent-copies.ts`. Sent mail of a
  conversation the user just deleted that is synced after the delete follows to Trash. Call
  `noteDeleted(accountId, emails)` from any new way to delete a conversation by hand.
- `compareConversationOrder(a, b)` — `packages/core/src/utils/conversation-membership.ts`.
  The order of a conversation's messages, also within one second: a reply after the mail it
  answers, then by UID. Sort
  with it (or `a.date - b.date || compareConversationOrder(a, b)`), and select
  `in_reply_to`, `"references"` and `uid` with any new light row.
- `joinNamedThreads(db, email)` — `packages/storage-node/src/thread-resolver.ts`. Makes one
  conversation of all those a stored mail names (same subject only, up to 100 messages).
  Call it inside the insert's transaction and recompute the threads it returns.
- `createChurnWait(logger, job)` — `apps/desktop/electron/services/connection-health.ts`.
  For a background job that runs in rounds: whether to hold off from a churning connection,
  with one log line when the wait starts and one when it ends.
- `messageIdForLog(messageId)` — `packages/core/src/utils/log-text.ts` (renderer:
  `@sarvinbox/core/log-text`). A Message-ID for a log line: the part before the "@". What
  the app sends or drafts ends in the user's own domain.
- `sameConnectionSettings(a, b)` — `packages/core/src/utils/connection-security.ts`
  (renderer: `@sarvinbox/core/connection-security`). Whether two server settings
  are the same connection (host, port, security, sign-in), whatever shape they are
  stored in; the password is not compared. Use it to tell a changed setting from a
  repeated one.
- `keepTrying(engine, accountId, { error, fresh, finish })` —
  `apps/desktop/electron/ipc/sync-handlers.ts`, over `SyncEngine.keepReconnecting`.
  A connect takes the reconnect ladder's place, so every connect path that fails
  calls it, or nothing is tried until the next regular check. It refuses for a
  refused sign-in, a security refusal, the server's connection limit, an account
  that is not in the registry, sleep and quit; `finish` is what is left to do once
  the engine gets in by itself.
- `accountFormFailureAnswer(error, fallback, offline, extra?)` /
  `ACCOUNT_FORM_MESSAGES` — `apps/desktop/electron/utils/ipc-failure.ts`, with
  `looksOffline()` in `apps/desktop/electron/utils/looks-offline.ts`. The answer for
  settings a person has just typed: a name nobody has, a port nobody answers, a port
  without TLS. Fixed sentences, the same codes as `ipcFailureAnswer`. Use it only for
  a form's own try, never for a connect that repeats saved settings.
- `isAccountInbox(folder)` — `apps/desktop/src/config/account-inbox.ts` (pure, main
  imports it too). Whether a folder is the account's Inbox, which always syncs.
- `useBackdropClose(onClose, { keepTyped })` — `apps/desktop/src/hooks/useBackdropClose.ts`.
  Close a dialog on a click beside it, spread on the element that covers the window.
  Never a plain `onClick` there: a drag out of a text field ends as a click on it.
  `keepTyped` keeps a form open once something was typed in it.
- `useUnsavedText(unsaved)` / `useSettingsTab(first)` / `holdsUnsavedText()` /
  `confirmDiscardText()` — `apps/desktop/src/hooks/useUnsavedText.ts`. Text in a form on
  a settings screen that goes when the form does. A form says so with `useUnsavedText`,
  and every way out, another tab included, asks before it takes the form away. Use it in
  any new form under Settings, AI, Security, the calendar or Contacts; a draft the screen
  itself keeps is reported with `onDirtyChange` instead. `leaveForms(go, onStay?)` is the
  same question for anything else that takes a form off the screen (another day, another
  contact): never close or replace one without it.
- `linkAddressFrom(typed)` (`apps/desktop/src/utils/link-address.ts`) / `LinkDialog`
  (`src/components/LinkDialog.tsx`). The address of a link the user makes, from what they
  typed (web and mail only), and the one window that asks for it. Electron has no
  `window.prompt`: it answers nothing, so never call it
  (`test/unit/src/utils/no-browser-questions.test.ts`).
- `CornerNotices` — `apps/desktop/src/components/CornerNotices.tsx`. The one place for
  cards in the lower corners: what can be undone (left), what became of a message and the
  extensions' cards (right). It stacks them, so none covers another. A new card goes in
  there and takes no position of its own.
- `nextUndoOrder()` / `undoneNext(state)` — `apps/desktop/src/store/undo-order.ts`. What
  "u" takes back: whichever was done last of the message on its way and the deletes. Give
  anything new that can be undone an `undoOrder`.
- `stillBeingMoved(storage, emails)` — `apps/desktop/electron/services/held-mail-change.ts`.
  The mails that cannot be moved again yet: an earlier move still waits and they have no
  Message-ID of their own (`hasServerIdentity`), so the next move could not find them after
  it. Ask it before a move that touches several emails, and count those as not done.
- `labelsChangedIn(accountId)` — `apps/desktop/src/utils/account-labels.ts`. Labels were
  made or removed by main itself (`labels:changed`): read them again where they are shown.
- `RowActionButtons` / `RowTick` / `RowStar` —
  `apps/desktop/src/components/email-list/RowButtons.tsx`. The buttons of a list row, for
  the wide row and the card. Add or change one there, never in one of the two, and build
  an icon button from `IconButton` (`components/Tooltip.tsx`; `checked` for a tick box),
  which gives it its tooltip and its name.
- `portForSecurity(kind, port, from, to)` — `apps/desktop/src/config/email-providers.ts`.
  The port to show when the security of a connection changes: the new default for an
  empty or usual port, the user's own port as it is.
- `connectionStatusText(status)` — `apps/desktop/src/components/connection-status.ts`.
  The one wording of the connection status, for the status bar and the account window.
- `connectionCheck.dropped(reconnecting)` / `recovered()` / `refused(why)` —
  `apps/desktop/src/services/connection-check.ts`. What App reports main's connection
  events to. The check decides what is shown and when: a drop once it has lasted
  `DROP_SHOWN_AFTER_MS`, a refusal at once and until it is solved.
- `keepSmtpDraft(accountId, config)` — `apps/desktop/src/store/slices/connection-slice.ts`.
  Sending settings that have not worked yet, kept on their account
  (`StoredAccount.smtpDraft`) without the password, to fill a form again. Never used
  to send: `smtpConfig` is what works.
- `settleCertificatePin(accountId, kind, server, worked)` —
  `apps/desktop/electron/services/secure-credential-store.ts`, called by
  `withCertificateApproval`. A certificate approved for changed settings (another
  host or port) stands beside the account's earlier one (`CertificatePinRecord.previous`),
  each for its own server only, until a connect decides: it worked, and the earlier
  one goes; it failed and the account keeps its settings (`settingsKept: true` in the
  connect's answer), and the new one goes. Any new user-started connect path must
  answer `settingsKept` when the account goes on with the settings it had, and pass
  `{ probe: true }` when it only tries settings out, so a test replaces nothing.
- `connectSmtp(config)` — `apps/desktop/src/store/slices/connection-slice.ts`. With
  settings from a form it marks the account they were for as set up for sending,
  whichever account is open when the check ends. A form only closes itself.
- `storeSettings(patch)` / `waitsForSave(key, waiting)` —
  `apps/desktop/src/components/settings/store-settings.ts`, over
  `saveSettingsPatch(patch)` in `apps/desktop/src/utils/app-settings.ts`. The one
  way a Settings page stores a choice: only the changed fields are written, a
  settings blob that cannot be read is never replaced, and what depends on the
  choice (the list, main's notification rules, the AI's profile) hears of it.
  `false` means nothing was stored. `waitsForSave` says which fields are typed
  text and wait for "Save Changes". Never write `sarvinbox-settings` whole.
- `canReadSettings()` / `startFreshSettings()` — `apps/desktop/src/utils/app-settings.ts` /
  `apps/desktop/src/components/settings/store-settings.ts`. Whether the stored
  settings can be read (`readAppSettings` answers the defaults either way), and the
  one way to replace ones that cannot: only after the user agreed, never ones that
  can be read. At launch `bootstrap/app-settings-sync.ts` first puts the core DB's
  copy back over a damaged one, and never sends a damaged copy to the DB.
- `SettingsSection` / `SettingRow` / `SettingSelect` —
  `apps/desktop/src/components/settings/SettingRow.tsx`. A group of settings, one
  setting (words left, control right) and a short list to choose from. Use them
  for a new row on a Settings page instead of copying the grid.
- `useMarkReadOnOpen()` — `apps/desktop/src/hooks/useMarkReadOnOpen.ts`. Whether
  opening a mail marks it read ("Mark mail as read when I open it"), kept up to
  date while the reader is open. Ask it before any new automatic mark-read.
- `openMailScreen(then?)` / `OPEN_MAIL_EVENT` —
  `apps/desktop/src/utils/open-mail-screen.ts`. Go to the Mail screen and only then
  do the next step (open a mail, switch the account). Unsaved text in Settings is
  asked about first, and "Cancel" runs nothing. Use it for any path that shows
  mail from another screen. A screen that opens another account only to show it
  registers `returnHomeBeforeMail(back)`: the user's own account is put back before
  the next step, not after it.
- `accountForEmptyAllInboxes(accounts, leaving)` — `apps/desktop/src/store/inbox-scope.ts`.
  Which account All Inboxes has to take in when it lists none any more. Use it
  wherever accounts leave the list.
- `updateAccount(accountId, changes)` — `apps/desktop/src/store/slices/connection-slice.ts`.
  The one action that edits an account (name, send-as addresses, color, All
  Inboxes, notifications).
- `receivingStatus(…)` / `sendingStatus(…)` / `STATUS_TEXT` / `STATUS_CARD` —
  `apps/desktop/src/components/settings/account-status.ts`. What an account's page
  says about receiving and sending. "Connected" only after the server accepted
  the account.
- `groupFolders(folders, host, categories)` —
  `apps/desktop/src/components/settings/folder-groups.ts`. Folders in three groups:
  mail folders, the user's own, and the AI's category folders. A bare category
  name counts as a category folder on Sarv's server only.
- `desktopPlatform()` — `apps/desktop/src/utils/desktop-platform.ts`. `mac`,
  `windows` or `linux`, for words that differ between them, never for a security
  decision. Use it instead of another `navigator.platform` check.
- `bootSettings(local, db, readDb?)` — `apps/desktop/test/helpers/boot-settings.ts`. For
  tests: the settings bootstrap as main.tsx runs it, over an in-memory
  localStorage and core DB.
- `recordResponseDelivered(accountId, response)` / `withUnsentResponses(values)` /
  `notifyCalendarChanged()` — `apps/desktop/electron/services/calendar-response-delivery.ts`.
  The answer to a meeting counts only when its email left: `smtp-handlers.ts` calls
  the first after a send succeeded, now or from the Outbox, and nothing else may
  write a given answer. The second joins to calendar data the answers that still
  wait or failed in the Outbox, also one given before the organizer moved the
  meeting, and drops the ones the user discarded there. Whatever
  `eventSources()` or `lookup()` returns goes through it before it reaches a
  window: `unsentAnswer` and `unsentBeforeChange` are main's own. The third tells
  open windows to read the calendar again.
- `unsentResponseText(unsent)` / `changedAfterAnswerText(answer)` /
  `refusedInvitationText(code, method)` / `SAYS_CANCELLED` / `RESPONSE_LABELS` —
  `apps/desktop/src/utils/meeting-response.ts`. The words about an answer and about
  an invitation the calendar cannot take, for the mail card and the calendar.
  Branch on the refusal's `code`, never on its text.
- `resolveCalendarZones(root, ownZone, work?)` / `calendarFileWork()` —
  `apps/desktop/src/utils/calendar-file-zones.ts`. Gives the times in a parsed calendar
  file a zone we know, from the zone's name or the rules in the file; one it cannot
  place stays as it is, to be refused by whoever reads it. Call it once after parsing
  any stranger's calendar text, before a time is read. `work` (`ZoneWork`) is what all
  zones of one file may cost, counted, not timed: leave it out for mail, pass
  `calendarFileWork()` for a file the user chose. Never ask ical.js for the offset of a
  stranger's zone elsewhere: a 500-byte one can take it seconds.
  `knownCalendarTimeZone(tzid)` (`windows-time-zones.ts` beside it) is one zone's name,
  Windows and Outlook names included, or null; it never guesses.
- `receivedName(value, max)` — `apps/desktop/electron/services/local-calendar-ics.ts`.
  A name or title out of a calendar file: hidden direction marks out, cut with "…"
  when it is too long. Use it for anything one line long from an invitation.
- `noteInAppListening(contents, on)` / `showsInAppNotices(window)` —
  `apps/desktop/electron/services/in-app-notices.ts`. Whether the page shows in-app
  notices now. Ask before sending one that must not be lost: a page that has not
  started yet drops it without an error.
- `holdsSender(text, address, names)` / `holdsWords(text, value)` —
  `packages/core/src/contact-enrichment/attribution.ts`. Whether a text shows the
  person at an address, by the address, a word of their name or the whole of a
  short one ("Bo Li", 王伟; one name a line when they have several), and whether it
  shows a value in whole words, however it is spaced or accented. Use them instead
  of `includes`: "CTO" stands inside "October".
- `isHtmlBody(row)` / `signatureText(row)` —
  `apps/desktop/electron/services/contact-signature.ts`. The text a sender's
  signature is read from, for HTML and for plain-text mail. Use it for any new
  reader of signatures instead of `raw_body` or `clean_body`.
- `recentInboundMail(sources, address, limit, ownAddresses)` —
  `apps/desktop/electron/services/contact-inbound-mail.ts`. The latest mail from one
  person over all given mailboxes, or why there is none (`own_address`,
  `awaiting_body`, `unverified_mail`, `no_inbound_mail`). Throws when a mailbox could
  not be read and the others had nothing.
- `startsAsHtmlPage(text)` — `packages/core/src/utils/html-text.ts`. Whether a text
  part is a whole HTML page, and not words that mention tags.
- `foldText(text)` — `packages/core/src/utils/fold-text.ts` (renderer:
  `@sarvinbox/core/fold-text`), with `withFoldText(db)` —
  `packages/storage-node/src/repositories/fold-function.ts`, which gives SQL the same
  function as `fold_text(x)`. A text as it is compared in a search or an order:
  lower case, without Latin accents, other scripts' vowel signs kept. Use it on
  both sides of a comparison.
- `signatureReviewNote(result, numberFound?)` / `ReviewNote` —
  `apps/desktop/src/utils/signature-review.ts`, with `scanNote` / `categoryReviewNote` —
  `apps/desktop/src/utils/contact-job-notes.ts`. The one line each job in Contacts ends
  with, phone numbers found included, and whether it failed. `mayHoldNumbers(result)` is
  whether there is mail to look for numbers in.
- `countLabel(count, one, many?)` — `apps/desktop/src/utils/count-label.ts`. A count
  with its noun: "1 contact", "1,204 contacts". Use it instead of another
  `n === 1 ? '' : 's'`.
- `useEscapeOutsidePanel(panel, open, onClose)` / `OWN_KEYS` —
  `apps/desktop/src/hooks/useEscapeOutsidePanel.ts`. Closes an open panel with Escape
  when the focus is no longer in it, and leaves the key to fields, other dialogs and
  questions. `OWN_KEYS` is the selector of places whose keys are their own.
- `clockTime(ms, timeZone?)` / `dateAndTime(ms)` / `dateRange(startMs, endMs, options?)` /
  `formatDateTime(ms, options)` / `clockPattern()` — `apps/desktop/src/utils/clock.ts`. Every
  time of day the app shows, in the window and in main's own texts, by the computer's 12- or
  24-hour clock; `clockPattern()` is for a date-fns `format`. Neither process can tell the
  clock by itself: main reads it with `readSystemClock()`
  (`apps/desktop/electron/services/system-clock.ts`) and starts the window with it. Never write
  `h:mm a` / `HH:mm`, `toLocaleTimeString`, `toLocaleString` or a bare `Intl.DateTimeFormat` for
  a time that is shown. In tests: `clock(hhmm)` / `onClock(clock)`
  (`apps/desktop/test/helpers/clock.ts`; `inLanguage` is gone).
- `categorySlug(name)` / `generatedCategorySlug(name)` / `isGeneratedCategorySlug(slug)` —
  `packages/core/src/utils/category-slug.ts`, with `RESERVED_TAG_NAMES` in
  `packages/core/src/utils/tags.ts`. The tag an AI category is stored under, made from
  the name the user typed; the generated one is for a name without a Latin letter or
  digit, or one that means something else as a tag. `RESERVED_TAG_NAMES` are the tags
  the app itself gives a meaning (a flag, a state, a folder's role): no label or
  category may be stored under one. Use them for any new way to name a category or label.
- `signOffOf(line)` / `greetingOf(line)` — `packages/core/src/agent/reply-style-lines.ts`
  (agent barrel). The sign-off or greeting a line really is, or null; never a sentence
  cut short. Ask them when learning AND when reading, because older versions stored
  cut lines.
- `AI_VERDICT_CLAUSE` — `packages/storage-node/src/repositories/agent-eligibility.ts`.
  Mail the AI gave a verdict on. `ai_processed_at` alone is not that: it is also stamped
  on mail closed because the AI is off. Every number about the AI's work uses it.
  `aiVerdictCount(db)`, beside it, is how many there are: no index covers it, so it reads
  the table again only after the database changed. Never count it by hand on a timer.
- `webSearchKey(unmoved?)` / `searchWeb(key, query)` —
  `apps/desktop/electron/services/web-search.ts`, with `WEB_SEARCH_KEY_ID` in
  `apps/desktop/src/config/web-search-key.ts`. The user's own web search key, kept in
  main's AI key store and bound to one address; the window only learns that one is saved.
- `claimsUnmadeChange(kind, text, done)` / `asksForChange(question)` /
  `contradictsEventStatus(fact, calendarLines)` —
  `apps/desktop/electron/services/inbox-assistant-claims.ts`. Whether an Inbox Agent
  answer says it did something it did not do, whether the user asked for a change (only
  then is "The email was archived" such a claim), and whether a fact says the opposite of
  the calendar line it quotes. Such an answer is refused, never shown. English wordings
  only: never let a screen rely on them alone (a card that waits says so by itself).
- `followsMeetingQuestion(chat)` / `refuseUncheckedTimes(text, instructions, problem?)` —
  `apps/desktop/electron/services/assistant-calendar.ts`. Whether a draft may still offer
  a time although its instructions name no meeting, and the refusal of one that does with
  a time neither the calendar nor the user gave.
- `waitingApproval(cards, nowMs)` — `apps/desktop/src/utils/inbox-assistant-approval.ts`.
  The newest change or setting card that still waits for the user. Use it for any place
  that shows "Awaiting your approval".
- `openStoredEmail(emailId, navigate)` — `apps/desktop/src/utils/open-stored-email.ts`.
  Open an email of the account on screen that the open list may not show. Selecting its
  id in the list opens an empty reader.
- `getsOlderMail(folder)` / `isArchiveExcludedFolder(folder)` —
  `apps/desktop/electron/services/older-mail-folders.ts`. Whether the app fetches a
  folder's older mail at all. Ask it before saying that older mail is still to come.
- `meetingSubject(subject)` — `apps/desktop/electron/services/assistant-calendar.ts`. The
  AI's subject for a meeting proposal, unless it names a time nobody checked.
- `spreadOver(items, count)` — `apps/desktop/electron/utils/spread-over.ts`. At most
  `count` of the items, spread over all of them.
- `isAutoChatViewEnabled()` / `isAutoChatExtractEnabled()` / `isBackgroundSplitEnabled()` —
  `apps/desktop/src/services/ai-features.ts`. The conversation switches, each including
  Conversation Mode itself. Never read the stored keys at a call site.
- `LogAggregator` — `packages/core/src/utils/log-aggregator.ts`. One log line per window
  for something that happens per email (the pipeline's "mail without an AI verdict").
- `missingPanelPages(manifest, hasFile)` —
  `apps/desktop/electron/services/extension-archive-rules.mjs`. The panel pages an
  extension's manifest names that are not there. The installer, the check of an
  installed copy and the build-time seed all ask it, beside `isAllowedArchiveEntry`.
- `usePanelInset(ref, shown)` / `besidePanel(width)` —
  `apps/desktop/src/components/extensions/panel-inset.ts`. How much of the window an
  open extension panel takes, as a CSS variable, and the `right` of something that
  floats at the edge and must stand beside the panel, not on it. Use it for any new
  floating card.
- `keepInInbox(storage, emailIds)` / `settle(accountId, emails)` / `isSettled(accountId, email)` —
  `apps/desktop/electron/services/late-spam-filing.ts`. The memory of what the app must
  not file as spam by itself (again): mail it filed before and mail the user put into the
  Inbox, by Message-ID. Call `keepInInbox` in any new path that puts mail into the Inbox
  for the user (a move, a restore, an Undo). A background pass that files asks
  `isSettled` first, on the row read just before, files with `fileAsSpam` and notes it
  with `settle`; both THROW when the memory is not to be had, and then nothing is filed.
  `fileLateSpam` is the pass for mail whose body took it over the line: it looks once at
  the rows the body stage named (`email:spam-by-body`, `awaitFiling`) and never searches
  the Inbox for marked mail.
- `noteMailOpened(ids)` / `wasOpened(id)` — `apps/desktop/electron/services/opened-mail.ts`.
  Whether the user opened a message since the app started. Ask it before a background
  pass takes mail away.
- `newPassphraseProblem(passphrase, repeated)` / `isLongEnoughPassphrase(passphrase)` /
  `PGP_PASSPHRASE_MIN_LENGTH` — `apps/desktop/src/config/pgp-passphrase.ts` (pure, main
  imports it too). What a passphrase that is being CHOSEN has to be: typed twice, 12
  characters. Never ask it about a passphrase a key already has.
- `isDatabaseDamage(error)` / `provesKey(error)` — `packages/storage-node/src/db-health.ts`
  (desktop: `@sarvinbox/storage-node/db-encryption`). Whether a failure says the
  database FILE is damaged or its key is wrong (never busy, disk full, I/O or a
  search-index mismatch), and whether it proves the key itself is right
  (`SQLITE_NOTADB` does not). Ask both before anything is offered or moved for a
  database that did not open.
- `probeDatabase(path, key, { check, read })` / `setDatabaseAside(path, target)` /
  `asideName(path)` — `apps/desktop/electron/services/database-files.ts`. What
  state a database file is in, read-only and never throwing (`unavailable` is "could
  not find out", never "damaged"), and the one way a damaged one leaves its place:
  renamed with its journal to `<file>.damaged-<date>`, never deleted.
- `ensureCoreDbForStartup({ restart })` / `closeCoreDb()` / `backupCoreDb({ forgetOlder })` —
  `apps/desktop/electron/services/core-db-recovery.ts` and `core-db.ts`. The startup
  check that stops with a dialog when the core DB is damaged, gone or locked, and its
  backup: only from a database that passed a check, through a temporary file, with an
  earlier copy that is renewed at most once a day and never by one without accounts.
  After storing something, `backupCoreDbSoon` (below). `forgetOlder` after removing something that must not come back with it. Anything new
  that only the core DB holds is also named in `ONLY_IN_THIS_FILE`, for its dialogs.
- `restartInOrder(relaunch)` — `apps/desktop/electron/services/shutdown-order.ts`. The
  way to restart the app while it is in use: asks about a message being written first,
  then schedules the new start and quits. False: the user stays. Never call
  `app.relaunch()` before that question; Electron cannot take it back.
- `openMailbox(storage, dbFile, accountId)` / `mailboxHooks(dbFile, accountId)` —
  `apps/desktop/electron/services/accounts-runtime.ts`. How main opens ANY mailbox
  database: a damaged or locked one is reported to the user once
  (`mailbox-recovery.ts`) and not tried again, and an upgrade is announced. Pass the
  hooks to every new `SQLiteStorage` in main, and open it with `openMailbox`.
  `ensureAccountRuntime` shares one opening per account: whoever asks meanwhile gets
  the same runtime.
- `keptMailboxFiles()` / `keptAttachmentFolders()` — same file. Mailboxes and
  attachment folders of accounts that a restored core DB does not list. Every sweep
  that deletes per-account files must leave them; both THROW when the list cannot be read.
- `core-db-keys.ts` (`apps/desktop/electron/services/`): the names of `registry_meta`
  entries that more than one module reads, and `parseTextList(raw)` for the lists in
  them. Put a new shared key there instead of spelling it twice.
- `LeftoverSweep` — `packages/storage-node/src/leftover-sweep.ts`. The paced,
  stoppable background pass that takes out of a mailbox what nothing reads any more
  (pictures of deleted mail, the old event log). Add another part there rather than a
  delete at startup; a failed read must delete nothing.
- `markUpgrading(on)` — `apps/desktop/electron/services/single-child.ts`. Says in the
  heartbeat that main will not answer for a while, so that a second launch does not end
  it. For any other work that holds the main thread for more than some seconds at startup.
- `keepAppCommand` / `takeAppCommand` with `useMenuCommands` —
  `apps/desktop/electron/menu/app-commands.ts` and `src/hooks/useMenuCommands.ts`. An
  application-menu item the WINDOW has to carry out: kept in main until the window
  fetches it, so it works on macOS with no window open. Add the next such item there.
- `foldersOfAccount(state, accountId?)` — `apps/desktop/src/store/account-folders.ts`.
  The folder list of the account a message belongs to (All Inboxes and the Inbox
  Agent show several). Use it wherever a renderer rule asks "is this Trash / Sent /
  Spam?" about a message; `state.folders` is only the account on screen, and
  judging another account's mail by it once deleted the wrong mail. Empty while
  that account's list could not be read: servers' usual names decide then.
- `staysListed(state, action, destination?)` — `apps/desktop/src/store/leaves-list.ts`.
  Whether archived or moved mail still belongs to the list on screen (All Email,
  Starred, labels, a search of all mail). Ask it before taking a row off for any
  new move-like action.
- `placedSections(state)` / `sectionShowing(state, threadId)` / `placeInSection(section, threadId)` —
  `apps/desktop/src/store/section-rows.ts`. Which conversations each section of the
  inbox shows, with its total, and where one stands ("26 of 88"). The one answer for
  the list, the keys and the reader's Older and Newer: never work it out from
  `sectionData`, which is only what was read for each section.
- `readOn(open)` / `openedRows()` / `forgetReadRows()` / `withReaderRows(state, fresh, shown)` —
  `apps/desktop/src/store/reader-walk.ts`. What the reader went through since it
  opened. Those rows stay in the section they were opened in until the reader closes
  or, beside the list, another mail is picked in it. Any control that takes the
  reader to the next mail opens it inside `readOn`, or it counts as such a pick; any
  new read of the list while a mail is open passes its rows through `withReaderRows`.
- `loadMailAfterOpen()` — `apps/desktop/src/store/reader-place.ts`, with
  `asOwnedNow(ids, accountIdFor, act)` in `apps/desktop/src/store/leaving-mail.ts`.
  Before the open mail leaves the inbox: loads the next one of its section when it is
  not loaded yet, and remembers whose the leaving mail is meanwhile, so that opening
  another account in that moment does not send the action there.
- `listedFolderOf(state)` — `apps/desktop/src/store/listed-folder.ts`. The folder the
  list shows, also for `in:trash` in All Inboxes, which stands for every account's own
  and has no id. Use it for "is this list Trash / Spam?", not `listedFolderId`.
- `categoryMessageOf(emails, folders?)` — `apps/desktop/src/utils/thread-utils.ts`
  (`EmailThread.categoryEmailId` on a row). The one message of a conversation that
  carries its categories: the newest received one, never the user's own reply or a
  draft. Use it for every control that shows or changes a conversation's categories.
- `useCategoryName(slug)` / `cachedCategoryDefs()` —
  `apps/desktop/src/components/email-list/CategoryBadges.tsx`. The name the user
  gave a category, from the one cached definition list. Use it instead of making a
  title from a slug, which is a hash for a name in another script.
- `<RowDate>` — `apps/desktop/src/components/email-list/RowDate.tsx`, on
  `formatListDate` in `apps/desktop/src/utils/format-time.ts`. The date of a list row:
  a clock time today (by `clockTime`), the day this year, the full date before.
- `serverSearchFolders(storage, query, range)` —
  `apps/desktop/electron/services/search-place.ts`. Which folders of the mail server
  a search is about, in the order to ask them (answered as `SearchRange.servers`,
  which replaces `server`). The window asks about them one at a time
  (`nextServerFolders` in `src/components/server-search.ts`, at most 20 per press).
- `mailPageKey(state)` — `apps/desktop/src/store/selection-store.ts`. What makes the
  list on screen another list (account, folder, search, filter, page). Ticks and the
  scroll position both start over when it changes.
- `toldInNotices()` — `apps/desktop/test/helpers/action-notices.ts`. The sentences the
  app showed in its notice bar during a test. Use it instead of spying on `alert`,
  which the mail list no longer calls.
- `messageFrameHeight(doc)` / `withFixedWindowHeights(html)` / `FRAME_PAGE_CSS` /
  `createFrameGrowth()` — `apps/desktop/src/utils/message-frame-height.ts`. How tall a
  message's frame must be to show all of it, its own margins included; the message
  with its window-relative heights (`100vh`, `vmin`, `vmax`) made fixed, without which
  such a mail grows for as long as it is open; and the end of that growth for the
  forms nobody thought of (`top:100%`). Use them for any new frame that shows a
  message at its full height, instead of the library's `measureFrameHeight`, which
  cuts margins off.
- `serializeDocument(document, original)` — `apps/desktop/src/utils/email-dark-mode.ts`.
  A parsed message as HTML again, in the shape it came in (doctype, `<html>`, `<body>`
  or a fragment) with its style sheets. Use it after changing a message through
  `DOMParser` instead of `body.innerHTML`, which drops the head.
- `withPlainTags(html, isPart?)` — `apps/desktop/src/utils/plain-tags.ts`, over
  `canBeCutAsText(html)` (`packages/core/src/utils/browser-markup.ts`, renderer:
  `@sarvinbox/core/html-text`). Call it on a message before anything is cut out of
  its text with a regex (`stripBlockingResources`, `stripActiveContent`): a cut in a
  value, in a comment or between two tags (`<a<link> href=…>`) makes words and links
  that no check has seen. A message for which that can happen is taken apart by the
  browser first and written out again in one pass; any other comes back as it is.
  Never take elements out of such a page, or rename them in it: beside or inside
  100,000 others that a sender wrote, a browser needs minutes for it. Nor write a page
  out without a limit: behind one unclosed `<b title="…">` a browser opens it once more
  in each paragraph, and 95 KB became 560 MB. Pass `isPart` where the message is put
  into a page of ours (print): without a doctype a browser reads tables by other rules.
- `ALWAYS_HIDDEN` — `apps/desktop/src/utils/email-frame-csp.ts`. The style sheet
  `withLeadingCsp` puts in front of every message: a sender's own rules cannot show
  what a page never shows (a title, the text of a style sheet or a `<noframes>`), which
  the app does not read as words. Two things are above it: an important rule in the
  element's own `style`, and the style sheet of a `<template shadowrootmode>`. For those
  the readings and `withPlainTags` see to it. `StandardDomParser` (`apps/desktop/test/helpers/standard-dom-parser.ts`)
  is a `DOMParser` for tests that reads a page by the HTML standard.
- `giveReaderTheKeys(reader?)` — `apps/desktop/src/utils/reader-focus.ts`. Gives the
  open mail the keys that scroll it, unless a field, a button or a dialog has them.
  Call it after anything that shows the open mail without opening it anew.
- `withoutEncryptedSource(row)` — `apps/desktop/src/utils/encrypted-message.ts`. A
  stored message as the window may show it: mail this app sent encrypted keeps its
  whole PGP source in `rawBody`. The reader maps every row through it once; do the
  same in any other view that draws, prints or summarises `rawBody`.
- `readerWalk(rows?)` / `rowBeside(step, walk)` / `wasOpenedFromList(state)` —
  `apps/desktop/src/store/reader-place.ts`. The rows Older and Newer go through, with
  the open mail in the place it had when it has left the list since, and the row
  beside it. Use them for any new way to the next mail, never `findIndex` on the list.
- `senderName(email)` / `NO_SENDER` — `apps/desktop/src/utils/thread-utils.ts`. Who a
  message is from, or "(no sender)". Use it instead of `fromName || fromAddress`
  wherever a name is shown.
- `stripSignatureOf(emailId, body, isHtml)` —
  `apps/desktop/src/components/email-detail/utils.ts` (plain text:
  `withoutTextSignature(text)` in `plain-text-quotes.ts`). A body without the sender's
  signature, HTML or plain text, once per body. Quoted mail keeps its own.
- `relativeDateParts(timestamp)` — `apps/desktop/src/components/email-detail/utils.ts`.
  The date of a message in two halves, "Dec 22, 6:36 PM" and "2 days ago", for a place
  that has no room for both.
- `hasNoMailbox()` — `apps/desktop/electron/services/no-mailbox.ts`. True only when no
  mailbox is open AND the registry, read through the throwing reader, lists no account.
  A handler the window calls at its first start answers "none" on it, without an error
  line. An unreadable registry or a mailbox that did not open stays a failure.
- `partialServerCategoryChange(...)` / `withServerImportance(...)` —
  `packages/core/src/utils/category-authority.ts`. What a server that only knows
  `$Important` may change of an email's categories: importance alone, never the
  category the user or the AI chose. Use them wherever categories read from the
  server are stored.
- `wakeBackfillIfBehind(storage)` — `apps/desktop/electron/services/backfill-scheduler.ts`.
  Starts the download of older mail at once when this account still lacks some.
  Call it after an account connects or its folders change; a call during a running
  pass is kept for the next one, never lost.
- `wakeOutboxOf(accountId)` — `apps/desktop/electron/services/outbox-service.ts`.
  Sends an account's waiting messages now that its server answers again. Call it
  after every connect the app made by itself: the engine's own reconnect, and the
  regular check of an account that is not active. It lifts
  the wait after a silent server only, never after a refused sign-in, and never
  throws.
- `openDeletedFolder(state)` — `apps/desktop/src/store/listed-folder.ts`. The path
  of the Trash or Spam folder whose list is open, or undefined. `emails:thread`
  takes it as its third argument and answers only that folder's messages; pass it
  for any new way to open a conversation from such a list.
- `noteStoredBody(email)` / `showStoredBodies()` — store actions,
  `apps/desktop/src/store/body-updates.ts`. The one place a text main has stored
  (`body:fetched`) reaches the rows on screen: the list, the open conversation,
  search results and the inbox sections, collected into one change. App hears the
  event for as long as the window is open; never add a second listener. A handler
  that stores or finds a text a row may be waiting for sends `body:fetched`.
- `healStuckPipelineRowSteps(maxAge)` — `packages/storage-node/src/repositories/agent-repository.ts`.
  The clean-up of rows no AI phase will ever pick up, in pieces of 500, for
  `runSteps`. Main uses this form; `healStuckPipelineRows` does it in one go.
- `createTurnQueue()` — `packages/core/src/utils/event-loop.ts`. Lets one caller
  continue per turn of the event loop, in the order they asked. For work that
  arrives together from independent calls (several fetched texts), where a
  `createLoopYielder` would wake them all in the same turn; a single loop keeps
  using `createLoopYielder`.
- `isAnotherMail(message, stored, here?)` / `createMailMatcher(here, ask?)` / `ownMailId(message)` /
  `isStoredAs(message, messageId)` / `thoseThatCanBe(messages, stored, here)` —
  `packages/core/src/imap/mail-identity.ts`. Whether a stored email and a message of the
  server that share a Message-ID are two different mails, and the id the second one is
  stored under. A Message-ID alone does not say which mail is meant (senders repeat it,
  and a forged mail can carry a real one's): ask this before linking, updating or acting
  on a row found by Message-ID, never `===` on the two ids. `ask` (`messagesUnder(client, folder)`)
  tells two alike mails of one folder apart: pass `{ client }` to `processBatch`.
- `originalMessageId(id)` / `sharedMessageId(identity, id)` / `replyHeaders(inReplyTo, references)` —
  `packages/core/src/utils/id.ts`. The Message-ID a stored mail came with (null when it came
  with none), the id of a mail whose Message-ID another mail here has, and In-Reply-To /
  References without an id of ours. Use the first for every search on the server and the
  last for every header that leaves this computer: `emails.message_id` can be one we made.
- `leaveOutOtherMail(client, storage, path, found)` — `packages/core/src/imap/message-lookup.ts`.
  Takes the finds of a Message-ID search that are stored here as another mail out of the
  result. `findMessages(…, storage)` calls it; pass `storage` for any new look-up that acts
  on what it finds.
- `uidsByStoredId(client, storage, path, ids)` / `uidsOfStoredMail(client, storage, path, row, hits)` —
  `packages/core/src/imap/message-lookup.ts`. The UIDs of stored mails in the selected folder,
  by the id each is stored under. Never take the first hit of a Message-ID search: several
  answers mean that nobody may act yet, and `unread > 0` means that "none" is no proof.
- `FolderSyncer.noteUidSpace(client, path, storage)` — `packages/core/src/imap/folder-syncer.ts`.
  Call it with the folder selected before a UID of any download or search beside the sync is
  used: it stores the folder's UIDVALIDITY, and forgets the old numbers (answer `true`) when
  the folder was numbered anew or its name was given to another one.
- `mailsToCompare(storage, folderId)` — `packages/core/src/imap/folder-list.ts`. A few of a
  folder's mails by UID, to tell it from another one under the same name.
- `rememberDeparted(db, …)` / `giveBackDeparted(db, email)` / `forgetLongDeparted(db, nowS)` —
  `packages/storage-node/src/repositories/departed-mail.ts` (table `departed_mail_state`,
  migration 110). What only this app knows about a mail (labels, snooze, categories) for
  seven days after its last folder let it go, so mail another device moves is not new when
  it turns up elsewhere. Any new path that deletes a row because the SERVER no longer has
  it goes through `unlinkOrDeleteFromFolder`, which remembers.
- `FolderListFollower` / `folderIdsFor(paths, known)` — `packages/core/src/imap/folder-list.ts`.
  What a folder list of the server says about the folders stored here: the same folder under
  a new name (proven by its mail), one that is gone (two lists in a row and the server's own
  "does not exist"), and the id of a new one. Never make a folder's id with
  `generateFolderId(path)` for a list: it ignores capitals, and folder names do not.
- `storage.renameFolder(id, { path, name })` — `packages/storage-node/src/repositories/rename-folder.ts`.
  The one way a stored folder gets another path: the tag on its mail, snoozed mail, waiting
  actions and filters change with it in one transaction.
- `isMailboxMissing(error)` — `packages/core/src/imap/imap-errors.ts`. The server itself says
  that it has no such folder. Not a refusal, a timeout or a lost connection: only this may
  lead to anything being removed here.
- `newMailboxDb(folders)` / `addMailRow(db, id, folderId, uid, tags)` —
  `packages/storage-node/src/test-support/test-db.ts`. A mailbox on the real schema with
  folders and mail, for a repository test. Use it instead of a hand-written table.
- `FakeImapServer.refuseToOpen(path)` — `packages/core/src/test-support/fake-imap-server.ts`.
  A folder that exists and that the server will not open. A path that does not exist answers
  as a real server does (`mailboxMissing`); the two are different facts.
- `ActionHooks` (`{ file?, takesBack? }`) — `packages/core/src/imap/operation-queue.ts`
  (exported from the imap barrel). What a caller of `move`, `copy`, `archive`,
  `moveToTrash`, `moveToSpam` or any `bulk*` method of the engine hands along so
  that a quit at any moment leaves this computer and the server agreeing: `file`
  makes the change here, run once the action is on disk and before the server
  hears of it; `takesBack` says that the caller puts the change back when the
  server refuses it at once, so no failed action is kept. Never write the row
  first and queue afterwards.
- `fileThenSend(send, file)` — `apps/desktop/electron/services/file-then-send.ts`.
  One change in that order, for a handler that answers as soon as it stands here;
  `accepted` tells later whether the server took it. For several messages use
  `refileGroup` (`refile-messages.ts`), one call per source folder, all of them
  started side by side (`Promise.all`), so that none waits to be stored until the
  server is through with another.
- `undoTagChange(now, before, after)` — `packages/core/src/utils/tags.ts`. Takes one
  change to an email's tags back and nothing else: `before` and `after` are the
  tags around that change, `now` those the row has today. A server refuses long
  after the click, and a label or star set in between stays. Read the row again
  and use it for any rollback; never write the old tag string back whole.
  `refileGroup` and the Inbox Agent's moves do, and leave a row alone that was
  moved on since.
- `tellPlaced(event, { requestId, action, accountId, emailIds })` —
  `apps/desktop/electron/ipc/email-handlers.ts`, heard with
  `followPlacement(action, onPlaced)` in
  `apps/desktop/src/store/slices/email-actions-slice.ts`. Main tells the window that
  the emails of one request stand in their new folder, long before a slow server
  answers, so that the list and the folder numbers are read again at once. Any new
  action that takes several emails out of a list sends it from `onPlaced`, and the
  window calls `beginRemoval(…).placed(ids)` (`store/pending-removals.ts`) first:
  a read that begins afterwards may show them where they are now.
- `discardFailedOperations(id?)` — `SyncEngine`
  (`packages/core/src/imap/sync-engine.ts`). The one way a failed action is thrown
  away: it first stores the question how the email stands on the server and sets
  the row to the answer, now or at the next connect. Never delete a row of
  `pending_operations` by hand; the app would go on showing the refused change.
- `hasAuthenticationVerdict(authStatus)` — `packages/core/src/utils/failed-authentication.ts`.
  Whether a stored `emails.auth_status` holds a verdict of a receiving server. The
  header check writes an empty one on mail nobody received (the user's own sent
  mail), so `auth_status != null` does not mean "received". Nor does a spam score:
  sent mail that is first read in Trash gets one. Restore from Trash therefore asks
  for the score AND an own address among the recipients (`restoreTargetFinder`).
- `getEmailTitles(ids)` — `packages/storage-node/src/sqlite-storage.ts` (optional on
  the storage interface). Id, subject and sender of some emails, without reading
  their whole rows. For a list that only names emails.
- `tryAgainText(connectionStatus)` — `apps/desktop/src/components/connection-status.ts`.
  The end of a "could not …" message: "Try again." while connected, "Check your
  connection and try again." only when there is none.
- `closeOutboxNotices()` — `apps/desktop/src/store/send-notice.ts`. Closes the
  notices that point to the Outbox; the Outbox page calls it whenever it has shown
  what waits there.
- `labelFolderPaths(folders, names)` / `labelFolderFinder(folders)` / `tagsOfLabel(label)` /
  `isUnderLabel(tags, label)` / `isFiledUnderLabel(email, label)` / `isLabelTag(storage, folderPath)` —
  `packages/core/src/utils/label-folders.ts` (renderer: `@sarvinbox/core/label-folders`).
  A label with "Show in webmail" is a folder on the server too, whatever prefix and
  separator the server uses, and the two can share one tag. These say which folders are
  a label's (`Label.serverFolders`, filled by `getLabels()`), which mail is under it, and
  whether the server holds a mail in its folder. Never compare a label's name with an
  email's tags by hand. Ask `isLabelTag` before a folder's tag is taken off mail or
  counted as "the folder has it": it answers yes when the labels cannot be read, so
  nothing is taken off. Inside the store: `labelTagsIn(db)`
  (`packages/storage-node/src/repositories/tag-membership.ts`, throws when unreadable);
  in the window: `openLabelFolders(state)` (`apps/desktop/src/store/list-rows.ts`).
- `queueAnswers(...)` — `apps/desktop/test/helpers/queue-answers.ts` (tests). A fake
  queue method that runs the caller's `file` hook as the real queue does, then
  answers or refuses. Use it instead of `vi.fn(async () => 'success')` for `move`,
  `archive`, `moveToTrash`, `moveToSpam`, `copy` and the `bulk*` methods.
- `isLocalAIEndpoint(url)` — `packages/core/src/utils/ai-provider-auth.ts`. A model
  server on this computer over plain http (Ollama, LM Studio). The page's content
  security policy keeps the window off every http address, so `aiProviderFetch`
  sends these requests through main (`proxyAiProviderFetch`, `local`), a typed key
  or none included. Never open the policy for them.
- `asksToChangeMail(message)` —
  `apps/desktop/electron/services/inbox-assistant-change-request.ts`. Whether the
  user's own message asks for a change of mail (English, German, Hindi, Hinglish;
  quoted text does not count, doubt answers no). Whole sentences: a word counts only
  where an order stands and with something it is done to. `englishOrders(message)`
  gives those places, for `asksForChange` too. Change the rule only with new lines in
  `test/unit/electron/services/change-request-messages.ts` (orders and look-alikes). `autoApplyWait({ asked, … })`
  (`inbox-assistant-change-sets.ts`) needs it: "Approve for me" applies nothing the
  user did not ask for. Every new write tool passes `asked`.
- `storedAiVerdicts(storage)` — `apps/desktop/electron/services/filter-ai-skip.ts`.
  `filterAiVerdict` for many stored emails: the rules read once, then a synchronous
  answer per id. THROWS when the rules cannot be read; send nothing then. Every
  background job that picks stored mail for the AI asks it (the first-email split
  and the contact signatures do).
- `automaticCategoryClause(alias)` / `bulkEligibleClause(alias, options)` —
  `packages/storage-node/src/repositories/agent-eligibility.ts`. No category of the
  user's or the mail server's own, and what a "Process More" run takes. The
  dashboard counts and the run selects with the same clause; a second one is how
  "pending" never reached zero.
- `tellProviderAnswered(provider)` / `askForWaitingMail()` —
  `apps/desktop/electron/services/ai-pipeline-signals.ts`. Tell the sorting pipeline
  that the AI provider answered (it stops waiting out a failure at once), or that
  mail waits, without importing the pipeline. Call the first from any new path that
  gets an answer from the provider (the proxy, "Process More" and every Inbox Agent
  call do).
- `queueUnaskedMail(storage, recent)` —
  `apps/desktop/electron/services/ai-unasked-mail.ts`. Opens again the recent mail
  that was closed while AI Assist was off or had no provider, except mail a filter
  keeps from the AI. Throws, and opens nothing, when the filters or the mailbox
  cannot be read.
- `noteAIProviderError(error, address)` / `aiProviderFailureSentence(error, address?)` —
  `apps/desktop/electron/services/ai-provider-failure.ts`. Mark an error where the
  AI provider is called, and the fixed sentence about it, which names the provider
  instead of "the server" or the internet. `inboxAgentFailureMessage` is built on it.
- `isAIOnThisComputer(url)` / `AI_ON_THIS_COMPUTER_UNREACHABLE` —
  `packages/core/src/utils/ai-provider-auth.ts`. Whether an AI address is this
  computer (http or https), and the sentence for one that does not answer: the
  internet connection is not why. Use both wherever such a failure is shown.
- `mayOfferTimes(chat, instructions)` / `refuseInventedTimes(text, instructions, conversation)` —
  `apps/desktop/electron/services/assistant-calendar.ts`. Whether a draft may offer
  meeting times (then the calendar is read for it), and the refusal of a time of day
  that is in neither the conversation nor the instructions. Days without an hour are
  not checked.
- `FirstSplitGetResult.keptFromAI` — `packages/core/src/utils/first-split.ts`. Set by
  `ai:firstSplit:get` when a "Skip AI checks" filter matches the email, or the
  filters cannot be read. Only a run with the trigger `manual` may go on then.
- `logActionUndone(emailId, actionId, storage)` —
  `apps/desktop/electron/ipc/agent-handlers.ts`. Marks an agent action as undone in
  the Activity list when the user took it back somewhere else, such as on an Inbox
  Agent card.
- `useAIAssistEnabled()` / `setAIAssistEnabled(enabled)` —
  `apps/desktop/src/hooks/useAIAssistEnabled.ts` and
  `apps/desktop/src/services/agent-settings.ts`. Read (live) and turn the one AI
  Assist switch from a page other than its own. Never store a second switch.
- `SetupError` — `apps/desktop/src/components/onboarding/SetupError.tsx`. What went
  wrong in a long setup form, placed right above the button that was pressed and
  scrolled into view. Use it instead of an error at the top of a form.
- `openInboxCategory(category)` — `apps/desktop/src/utils/open-inbox-category.ts`.
  Opens one category of the Inbox of the account on screen, whatever folder, search
  or view was open. Use it wherever a count of Inbox mail by category is a link.
- `joinNames(names)` / `namesBeside(count, stored)` — `packages/core/src/utils/address-tokens.ts`.
  The one way display names are written to `to_names` / `cc_names` / `bcc_names` and read
  back beside their addresses: a name with a comma ("Singh, Neha") is kept in quotes, and
  a list that does not fit the addresses (a row stored before that) names nobody instead of
  giving people somebody else's name. Never `names.split(',')`.
- `quotedListParts(list)` — `packages/core/src/utils/address-tokens.ts`. The parts of a stored
  list of people or of names, cut at its commas except inside a quoted name. A message the
  user sent keeps names in `to_address` (`"Singh, Neha" <neha@…>, tom@…`), so never
  `to_address.split(',')`. For the addresses alone, `addressTokens` is enough.
- `withTableLines(slice)` — `apps/desktop/src/components/composer-table.ts`. Lines and room for
  a pasted table that says nothing about either, put into the message itself. Nothing draws
  on a table later: what the writer sees is what is sent, and the signature or forwarded
  message of a draft goes out as it came.
- `chatRecipients(addresses, names)` —
  `apps/desktop/src/components/email-detail/chat-message-adapter.ts`. A stored To or Cc as
  `@sarv-in/email-chat-view` takes it: the library cuts names at every comma, so such names
  go beside their addresses. Use it wherever a mail is handed to the library.
- `splitForwardDraft(html)` — `apps/desktop/src/utils/forward-quote.ts`. The user's note and
  the forwarded message of a saved forward, apart, so that what is added (the signature)
  goes between them. All of it is the note when there is no forwarded message at its end.
- `sortByMainsList` / `loadAccountsToAdd` / `saveAccountsToAdd` / `choicesOf` /
  `openAddAccount(accountId?)` — `apps/desktop/src/store/accounts-to-add.ts`. The
  accounts the window still knows and main's registry has lost (a restored or new
  core DB). They are never in `accounts`, where one showed another account's mail
  under its name. Only a main list that was READ moves anything. Open the add form
  with `openAddAccount`, never by dispatching the event by hand.
- `settingsOnScreen(state)` — `apps/desktop/src/store/settings-on-screen.ts`. The
  IMAP settings of the account on screen, from its own row when the window lost the
  current ones. Use it instead of `state.imapConfig` wherever its absence would mean
  "nothing to connect".
- `answerCause(error)` — `apps/desktop/src/utils/answer-cause.ts`. `failureCause` for
  a renderer log line about something main answered: "no code given" instead of the
  class `Error` / `object`, which says nothing.
- `closeSendNoticesOf(composeId)` — `apps/desktop/src/store/send-notice.ts`. Closes
  what was said about a failed send of one message once it is sent. Pass the
  composer's `composeId` to `reportSendFailure`, or its notice stays.
- `UNSAVED_TEXT_QUESTION` — `apps/desktop/src/config/unsaved-text-question.ts`. The one
  question before typed text in Settings is thrown away; the window asks it when a
  screen is left, main when the window or the app closes.
- `isFileRefused(error)` — `packages/storage-node/src/db-health.ts` (import
  `@sarvinbox/storage-node/db-encryption` in the desktop app). Whether SQLite could not
  open a file at all, or not for writing (rights, a disk that refuses). Its contents
  may be whole, so it is never treated as damage, and it is tried again: rights can be
  put right while the app runs.
- `DbKeyFileError` (`why`: `unreadable` | `no-key` | `sealed-elsewhere`) —
  `apps/desktop/electron/services/db-key-store.ts`. There is a key file and it is no
  use. A key store that is not available is not this: it says nothing about the file.
- `keyStoreName(platform?)` — `apps/desktop/electron/services/os-encryption.ts`. What
  keeps the app's secrets, in the user's words ("your Mac’s keychain", "your Windows
  sign-in", "your system keyring"), for the middle of a sentence.
- `backupCoreDbSoon()` — `apps/desktop/electron/services/core-db.ts`. A new backup of
  the core DB one second after the last call. Use it after storing something a
  restored account cannot do without (an account, how it sends, a new password): an
  account is stored in several steps, and `backupCoreDb()` between two of them keeps
  one without its password. Removing an account still copies at once
  (`backupCoreDb({ forgetOlder: true })`).
- `endOnSignals(beforeQuit)` — `apps/desktop/electron/services/shutdown-order.ts`. The
  one place that listens for SIGTERM, SIGINT and SIGHUP: a normal quit with nothing
  asked. It registers once the app is ready, because Chromium replaces any handler
  that is there before. Never `process.on('SIGTERM', …)` while main.js is evaluated.
- `useHasNoAccount()` — `apps/desktop/src/hooks/useHasNoAccount.ts`. Whether the app has
  no account at all. A screen that reads a mailbox then shows `NoAccountEmptyState` and
  asks main for nothing.
- `mineContactPhones(storage, reviewed?)` — `apps/desktop/electron/services/contact-phone-mining.ts`
  (IPC `contacts:findNumbers`). The one search for phone numbers in signatures: everybody (Scan), or only
  the contacts just reviewed, weighed against what their colleagues' mail showed before, or the
  switchboard reads as a direct line. One run at a time. A contact is read again when newer mail came, or,
  where a text was missing, when `storage.countInboundTexts(email)` changed. `phones_mined` keeps what the mail
  said: a contact's own numbers by number, those in a signature they quoted as `<author> <number>`, and
  `#seen <mails>/<texts>`: look a number up in it, never list it. A review never takes a number away.
  `mailSourcesFor(storage)` beside it is every mailbox to read.
- `storedSpamReasons(stored)` — `apps/desktop/src/utils/spam-reasons.ts`. The spam filter's stored
  reasons in this app's words. Use it instead of `parseSpamReasons` wherever they are shown.
- `blocklistStatus()` — `apps/desktop/electron/services/reputation-service.ts`. Whether the blocklists are
  asked, and if not, why (`off`, `no-service`, `bad-servers`, `unreadable`). Only "off" is the user's choice.
- `keyring.signerTrust(senderEmail, fingerprint)` / `PgpKeySource` `'autocrypt-verified'` —
  `apps/desktop/electron/services/pgp-keyring.ts`, `packages/core/src/pgp/types.ts`. What stands behind the
  key a message was signed with: `vouched`, `unproven` or `conflicting`. A valid signature is green only
  for a vouched key: a forged mail can bring its own. `autocryptSighting(message, auth)` carries whether the
  sender's domain vouched for it, and an unproven mail changes nothing about a better key.
  `keyring.proveHeldKey({ fromAddress, header })` raises a key that is held as unproven when a stored mail
  proves it; it never learns a new one.
- `vouchedAutocryptHeader(source, imapHost)` — `packages/core/src/imap/header-stage.ts`. The Autocrypt header of
  a stored message, when the sender's domain vouched for it AND the account's own server wrote that down: a
  known authserv-id (`receivingAuthserv`), a provider that always writes the topmost line
  (`writesTopmostAuthResults`, `receiving-authserv.ts`), or a line that stands above the first `Received` of a
  delivery from outside. A typed `dmarc=pass` is none of these. Use this rule, never `auth.dmarc` alone, for
  anything that decides whose key is whose.
- `onPgpKeysChanged(listener)` / `gatherKeyChanges(announce)` — `apps/desktop/electron/services/pgp-service.ts`
  (window: `electronAPI.pgp.onKeysChanged`). One event for any added, changed or removed key. A screen
  that shows or uses keys listens to it instead of reading them once.
- `watchPanelLoads(contents, report)` — `apps/desktop/electron/services/extension-panel-protocol.ts` (window:
  `extensions.onPanelFailed`). An extension panel this window could not load, which the page around it
  cannot see. The panel's `frame-ancestors` names the app's own page: its origin, or `file:` in a release.
- `lacksProgramFiles(extensionPath)` — `packages/core/src/extensions/extension-loader.ts`. Whether an
  installed extension is missing files that installing it again puts back: the program its manifest names,
  a panel's page, the manifest or the folder. An extension that is only a panel has no program and lacks
  none. Ask it for a loaded one too: with a panel it loads without its program. False when the folder cannot
  be read: that says nothing about what is in it.
- `mendScannerExtension(extensionsDir)` / `shippedScannerExtension()` —
  `apps/desktop/electron/services/antivirus-extension-files.ts`. The antivirus extension comes with the app and
  is not in the library, so nobody could install it again: its missing files are put back before the
  extensions are loaded. One the user removed stays removed.
- `eventStanding(event, source)` — `apps/desktop/src/components/calendar/calendar-view.ts`. "declined",
  "cancelled", "not answered", "tentative" or nothing. A declined meeting is STORED as cancelled: never
  show `event.status` itself.
- `showWhenAdded` — `apps/desktop/src/utils/scroll-into-view.ts`. A `ref` that brings a message into sight when
  it appears; give the element a `key` of its text so that the next message is brought into sight too.
- `repliesToAllByDefault()` — `apps/desktop/src/utils/app-settings.ts`. Whom the "Default reply behavior"
  setting answers. Only a stored `replyAll` counts as everyone; anything else, unreadable settings included,
  is the sender. Read it at each key press, never once per mount. Used by the `r` / Shift+R actions
  (`REPLY_DEFAULT`, `REPLY_DEFAULT_POPUP`), the toolbar's key hints and the lesson.
- `YIELDS_TO_OWN_KEYS` — `apps/desktop/src/config/keyboard-shortcuts.ts`. Actions whose default key goes to
  whatever the user gave that key to. Such a row has `keys: []` in `getEffectiveShortcuts()`; show "No key" or
  leave it out, and never store an empty list. Add an action here when a new default could take a key somebody
  already uses.
- `popupHoldsDraft(messageId, takesCursor)` / `answerForPopupDrafts(claim)` —
  `apps/desktop/src/utils/popup-draft.ts`. Whether a stored draft is the message in the compose window right
  now; asking brings that window forward, with the cursor in it only when the user clicked the draft
  (`takesCursor`). Ask it before opening a draft in the popup from a new place. The window knows every
  Message-ID its message was saved under (`holdsDraft` of `useDraftAutosave`); main names the composer in
  `drafts:saved` (`composeId`).
- `pickMail(open)` / `wasPicked(emailId)` — `apps/desktop/src/store/reader-walk.ts`. Whether the user asked
  for the open mail itself (its row clicked, or Enter on it) rather than came to it with Delete, Undo, Older
  or Newer (`readOn`). A composer that opens for a saved draft takes the cursor only then (`openedItself` on
  `InlineReply`, `ComposeEmail` and `editDraftInComposer`). Wrap any new way to open a row in `pickMail`;
  without it nothing takes the cursor.
- `settleSenders(deps, emails, verdict, own, { wholeConversations })` —
  `apps/desktop/electron/services/spam-verdict-actions.ts`. Whom a spam report blocks. Pass
  `wholeConversations: true` only where the user judged whole conversations (the list, the reader, `!`): it
  then looks at every stored message, blocks whoever started the conversation, and nobody when that is in
  doubt or cannot be read. The menu of one message and the Inbox Agent never pass it.
- `focusTextIn(root)` — `apps/desktop/src/hooks/useComposerKeys.ts`. The cursor into a composer's text where
  it was, not before its first word.
- `providerErrorBody(status, raw, codeOnly?, provider?)` / `AI_PROXY_NETWORK_MESSAGE` —
  `packages/core/src/utils/ai-error.ts`. What main hands the window of an AI provider's error reply: a fixed
  sentence and a known code, never the reply. `codeOnly` leaves the wording to the status and the code alone
  (a server on this computer); pass the provider's type, or a refusal by another server can be worded as
  Sarv's.
- `HOST_REQUEST_FAILED` — `packages/core/src/extensions/runtime/extension-bridge.ts`. The one sentence an
  extension gets for a host call that failed, unless the failure is a `UserFacingError`. Throw a
  `UserFacingError` in an extension backend for a sentence the extension may read.
- `fileFieldsOf(message)` / `FileFields` — `packages/core/src/utils/empty-body.ts`, carried by
  `FetchedBody.files`. Which files a body fetch found. Every new sender of `body:fetched` spreads them into
  the event, or a row on screen keeps the sync's guess about its paperclip.
- `writeExtensionNotice(logger, budget, extensionId, notice)` —
  `packages/core/src/extensions/runtime/log-budget.ts`. The app's OWN line about an extension ("a host call
  failed: ENOENT"), written whole in a release and on the extension's budget. Only the app's words and
  `failureCause(error)`, never a word from the extension, a server or a mail; those go through
  `writeExtensionLog`, which hides them in a release.
- `pgp.choice` / `PgpChoice` — `apps/desktop/src/hooks/usePgpCompose.ts`, `src/utils/pgp-compose.ts`. What the
  user chose about encrypting and signing. Every path that takes a message away and brings it back hands it on
  as `pgpChoice`, with `readReceipt` and `followUp`.
- `quotesMessage(html)` / `splitQuotedDraft(html)` — `apps/desktop/src/components/email-detail/utils.ts`, with
  the editor mark `QuotedMessage` (`src/components/composer-quote.ts`). Whether a draft already holds the
  message it answers, in any language, and where that begins.
- `showsConversationOf(state, draft)` / `openConversationOf(draft)` —
  `apps/desktop/src/utils/restored-conversation.ts`. Where an inline reply or forward goes that comes back
  (Undo, a refused send): the reader takes `restoreDraft` only when it shows that conversation, otherwise it
  waits in the store and App opens the conversation. Every path only sets `restoreDraft`.
- `useAccountFolders(accountId)` — `apps/desktop/src/hooks/useAccountFolders.ts`. The folders of a named
  account, the open one or another; a late answer about the account before is dropped.
- `loadThread(id, { quiet: true })` — reads the open conversation again without the spinner. Use it for every
  reload of a conversation that is already open: the spinner takes a reply box off the page, and it comes back
  empty.
- Tests: `agentWrote` / `recordAgentDraft` — `apps/desktop/test/helpers/agent-drafts.ts`. Marks a draft as
  written by the AI.
- `HANDED_OVER_STATUS` / `isBeingSent(send)` / `mayHaveBeenSent(send)` / `SEND_MAYBE_SENT_MESSAGE` —
  `packages/core/src/smtp/send-status.ts` (renderer: `@sarvinbox/core/send-status`). An Outbox row the mail
  server has got whole and not answered for yet (`pending_sends.status = 'handed_over'`), and one it never
  answered for. Nothing may send such a row again by itself; only the user's own Retry on that row does. Ask
  `isBeingSent` instead of comparing with 'executing', and `mayHaveBeenSent` before any bulk retry. The row is
  known again by the start of its text, so change the sentence only together with that function.
- `SendHooks.onHandedOver` / `SendResult.maybeSent` — `packages/core/src/types/smtp.ts`. Called in the moment
  the last byte of a message is out, and the answer "handed over, never confirmed" (then `transient` is
  false). Any new caller of `SMTPClient.sendEmail` or `sendEmailFromMain` that tries again by itself checks
  `maybeSent` first.
- `SendEmailOptions.automatic` — same file. Set it on every mail nobody pressed Send for: it becomes
  `Auto-Submitted: auto-replied` (RFC 3834), beside the read-receipt header.
- `markReplyHandedOver(decisionId, messageId)` / `settleHandedOverReply(decisionId, sent)` /
  `lastAutomaticAnswerAt(threadId)` — `packages/storage-node/src/repositories/agent-repository.ts`, with
  `AUTO_SENT_ACTION` / `AUTO_MAYBE_SENT_ACTION` in `packages/core/src/utils/ai-actions.ts` (renderer:
  `@sarvinbox/core/ai-actions`). An automatic reply is written down as "may have been sent" BEFORE it leaves,
  in the tick of the last gate, and settled after the answer. Whatever asks what the agent sent counts both
  values.
- `isGoneSync(emailId)` — `packages/storage-node/src/repositories/email-repository.ts`. Whether an email is no
  longer the user's mail: not stored, in Trash or Spam, or judged spam. Synchronous, for a check in the same
  tick as the action; it throws when it cannot be read, which is not "still there".
- `hasUnsentAnswerSync({ id, threadId })` — same file. Whether an answer the user wrote to this email, or in
  its conversation, still waits in the Outbox (Undo, scheduled, offline, refused, may have been sent). No Sent
  copy and no draft says so yet; ask it before answering or drafting by itself. Synchronous; throws when it
  cannot be read.
- `withOnlyOwnPictures(html, draftHtml, { keepPictures })` — `apps/desktop/src/utils/ai-written-html.ts`. HTML
  a model wrote, with nothing in it that loads except the user's own pictures. Run it on any model HTML that
  is shown or goes into a mail.
- `SyncEngine.onSpareConnection(work)` — `packages/core/src/imap/sync-engine.ts`. Runs `work(client)` on a
  connection of the pool, or on the watching one where the account has no pool, and then puts that one back on
  the Inbox. Use it for any job on an account's connection instead of `getClient()`: left in another folder,
  the account says "Live" while its new mail stays unseen. Saving and deleting drafts and the copy in Sent go
  through it. The operation queue says itself when it is done with that connection (`onConnectionFree`).
- `SyncEngine.fetchNewMail(path, fromUid, uidNext)` with `firstUidToAsk`
  (`packages/core/src/utils/folder-drift.ts`). A folder's new mail by its UIDNEXT: headers only, at most 100,
  quiet. Used by the 5-minute folder check.
- `foldersKeptComplete(folders)` — `apps/desktop/electron/services/backfill-scheduler.ts`. The folders whose
  mail the app keeps complete (on Gmail only All Mail and Trash; never Spam or a folder that is switched off).
- `readRecurrenceRule(component, event, refuse)` / `icalDateText` / `ICAL_WEEKDAYS` —
  `apps/desktop/src/utils/calendar-rule.ts`. The ONE reading of an iCalendar RRULE, for the calendar (main)
  and the invitation card (renderer), so the two never say different things. Throws what `refuse` makes of a
  rule the app cannot follow exactly.
- `meetingRepeats(repeats, meeting, timeZone)` — `apps/desktop/src/components/calendar/calendar-view.ts`. How
  a meeting that may not be on the calendar repeats, in the calendar's own words.
- `OpenAccountLabel({ accountId? })` — `apps/desktop/src/components/OpenAccountLabel.tsx`. " —
  asha@acme.example" behind the heading of a list that belongs to one account: the open one, or the one named.
  A list under it must load again when `activeAccountId` changes.
- `dismissHeldBackCard(send?)` / `HELD_BACK_CARD` — `apps/desktop/electron/services/extension-ui-backend.ts`.
  Takes away the "Extensions did not start" notice. Never reachable from an extension's own `dismiss`.
- `isForwardSubject(subject)` — `packages/core/src/utils/validators.ts`. Whether a subject says that the mail
  passes another one on ("Fwd: …", not "Re: Fwd: …"). Auto-send asks it (`userWroteThemselvesTo` in
  `unified-pipeline-service.ts`): somebody the user only forwarded mail to is a stranger.
- `AUTOMATIC_MAIL_HEADER_NAMES` — `packages/core/src/imap/header-stage.ts`. The headers `automaticReplyOf`
  reads beside the bulk ones. The header fetch asks for exactly these names: one it reads and the fetch omits
  never says anything.
- A question (`ConfirmDialogView`) does not take Cmd/Ctrl+Enter as an answer, because that is the send key,
  and keeps every other key until it is answered, `u` for Undo included.
- While a reply or forward is open, the reader does not change between List and Chat by itself (`viewShownRef`
  in `useEmailDetail.ts`).
- Whom a spam report is held against goes through `answerableSenders` / `withoutForgedNames`
  (`spam-verdict-actions.ts`): a known person whose name was forged is not blocked, not reported and not put
  into `doubtful`.
- A channel that turns an extension on or off, installs, updates or removes it calls `endHoldWhenNoneIsLeft()`
  (`apps/desktop/electron/ipc/extension-handlers.ts`): with the last extension held back at launch the notice
  goes and the next start holds nothing back.
- `inboxQuickFilter(state, query)` / `isQuickFilterOn(state, query)` —
  `apps/desktop/src/store/inbox-quick-filter.ts`. The quick filter a bare word
  (`is:unread`) stands for in the list on screen, or null where it is searched
  for; and whether exactly that one narrows the list now. `setInboxFilter` sets
  what it is given and only null clears it: a control that switches a filter off
  on a second click asks `isQuickFilterOn` itself.
- `SplitView` + `split-view.css` — `apps/desktop/src/components/SplitView.tsx`.
  The vertical split. A list pane shown in it carries the class `split-list` and
  no width of its own; the widths, and the point where one pane is shown at a
  time, stand in the stylesheet only.
- Rule in `MessageProcessor.processBatch` (`isCopy`): on a server other than
  Gmail each copy of a mail has flags of its own, so only the message the row is
  filed under (`emails.folder_id`) decides Important, the star and the category
  keywords, as in `syncFlags`. A copy says only which category folder it is in.
- `searchContactSuggestions(typed)` / `contactLabel(contact)` / `startsWithTyped` —
  `apps/desktop/src/utils/contact-suggestions.ts`, with `ContactOptions`
  (`src/components/ContactOptions.tsx`) for the rows. The ONE order in which the app
  suggests people (To, Cc, Bcc, an "@" in the text): the contact directory's
  'relevance', then whoever's address or name starts with the typed text first. Use
  them for any new place that offers people; never call `contacts.list` with an empty
  search there.
- `mentions` of `RichTextEditor`, from `useCompose` — `useMentionList`
  (`apps/desktop/src/hooks/useMentionList.tsx`), `findMention` / `composerMention`
  (`src/components/composer-mention.ts`), `mentionCandidates` / `peopleInFields`
  (`src/utils/mention-people.ts`). The people an "@" offers: the contacts, who is in a
  field, and who is on the message that is answered (`peopleOnMessage` in
  `src/utils/reply-recipients.ts`, handed to `useCompose`). A mention is stored as an
  ordinary `mailto:` link (`mentionLink(address)`) whose text begins with "@", so drafts,
  sent mail and other programs need nothing for it; a link without the "@" is an address
  that was only written down and mentions nobody (`mentionedEntries` answers whom a text
  mentions: give it the user's own words, not what they quote). Whoever is mentioned and
  gets the mail in no field yet is added to To, and taken out again by Undo only
  (`onMentionUndone`): a mention that is deleted or rewritten does not prove that the
  person should not get the mail. When a composer addresses its message anew (Reply to
  Reply All, or back) it goes through `addressAnew` of `useCompose`, which keeps them;
  show the To row when it answers true.
- `usePlacedMenu(menuRef, { open, anchor, … })` — `apps/desktop/src/hooks/usePlacedMenu.ts`.
  Where a menu drawn over the page stands beside a box (a button, the cursor in a text)
  while things scroll or the window changes. `AnchoredMenu` is built on it; use that for
  a menu with a button.
- `boundedHtml(html)` / `installBoundedParser()` — `apps/desktop/src/utils/bounded-html.ts`.
  A page within what a browser can draw (levels, text formats in each other, forms,
  words without an end …), every word and link kept: what stands too deep is put
  beside the elements around it. The very same string when it is within the limits
  already, as ordinary mail is. `main.tsx` puts the second under every `DOMParser` of
  the window, the chat library's too. A page that goes to a frame or to paper as text
  asks for the first itself, on the string it hands over. Never put mail into
  `innerHTML` past them. Each limit has a shape in `bounded-html.test.ts` that is
  slow without it; a new limit needs one too, and must leave ordinary mail as it is.
- `PLAIN_LAYOUT` — `apps/desktop/src/utils/email-frame-csp.ts`. The rule in every mail
  frame, before the sender's own, that switches off layouts a browser tries out again
  for each level (columns, anchors). A new CSS feature of that kind goes in there.
- `stripHtmlTags(html, { isWhole: true })` — `packages/core/src/utils/html-text.ts`.
  Without it only the first 5 MB are read. Set it where the words are shown to the
  user as the whole mail.
- A style rule for the mail frame never has `:has()` on a row or a box: Chromium asks
  it again for every child, and one long row held the window for half a minute.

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
