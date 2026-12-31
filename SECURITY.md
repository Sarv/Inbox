# Security Policy

Sarv Inbox is an email client — it handles credentials, OAuth tokens, and the
full contents of your mailbox. We take security reports seriously and appreciate
responsible disclosure.

## Supported versions

Security fixes are applied to the latest release on the `main` branch. Older
versions are not maintained.

| Version | Supported |
| ------- | --------- |
| latest (`main`) | ✅ |
| older releases  | ❌ |

## Reporting a vulnerability

**Please do not open a public issue for security vulnerabilities.**

Report privately via one of:

1. **GitHub Security Advisories** (preferred) — use the repository's
   **Security → Report a vulnerability** tab. This keeps the report private
   until a fix is released.
2. **Email** — `support@sarv.com` with the subject `[Sarv Inbox] Security`.

Please include:

- A description of the issue and its impact.
- Steps to reproduce (a minimal proof-of-concept if possible).
- Affected version / commit and platform (macOS, Windows, Linux).

## What to expect

- **Acknowledgement** within 3 business days.
- An initial assessment and severity rating within 7 business days.
- Coordinated disclosure — we'll agree on a timeline and credit you in the
  release notes unless you prefer to remain anonymous.

## Scope

Areas we consider especially sensitive (in-scope, high priority):

- Credential / OAuth token storage and handling.
- TLS/transport security for IMAP and SMTP connections.
- Rendering of untrusted email content (HTML sanitization, sandboxing).
- Handling of attacker-controlled links and external-URL opening.
- Any path that could lead to remote code execution in the Electron process.

Out of scope: issues that require a already-compromised local machine, or that
only affect unsupported/self-modified builds.

Thank you for helping keep Sarv Inbox and its users safe.

## Local credential protection

New persistent secrets require the operating system's secure store: Keychain on
macOS, DPAPI on Windows, or a supported Secret Service/KWallet backend on Linux.
Inbox refuses new plaintext writes and Chromium's Linux `basic_text` fallback.
Startup checks secure-store access before opening persistent app services and
offers recovery instructions and an explicit restart when access is unavailable.
On macOS, Inbox first requests authorization through Security.framework's native
dialog. The app never collects the Mac login password or changes Keychain access
controls. A successful unlock status is followed by an actual encryption and
decryption check: macOS can report an unlocked Keychain while operations still
fail. An in-app retry uses a fresh process when Electron has cached the failure.
If macOS continues rejecting access, OS session recovery may still be required.
Inbox does not reset or replace the user's Keychain.

Current secure-store availability and saved-data protection are separate facts.
Security → Overview reports the database key and the saved credential, OAuth,
AI, scanner and OpenPGP stores independently. An unavailable or failed check is
not proof that existing encrypted data is plaintext. These checks return protection
metadata only; they do not expose passwords, tokens, private keys or mail keys.

Older plaintext database keys remain readable for recovery. When OS protection
is available, Inbox verifies and atomically rewraps the same key with owner-only
permissions. It does not rotate the database key, reset the profile, replace
unreadable encrypted keys, or leave a plaintext recovery copy. Existing Linux
`v10` ciphertext is treated as unprotected; `v11` identifies the OS-backed form.
Any separate legacy credential copies remain visible in the protection report.

## Where sign-in tokens may be sent

An OAuth access token for a mail account also opens that mailbox, so the main
process decides where each one may go. The window that renders mail and
settings can name an address (a mail host, an AI address, the reputation
service address), but the main process checks it against these rules before
any token is read, and refuses anything else. The rules for mail hosts, Sarv's
AI edge and Sarv's reputation service live in
`packages/core/src/oauth/token-destinations.ts`.

- Every provider's token goes to that provider's own OAuth endpoints (token
  refresh, user info, sign-out) and to its IMAP and SMTP hosts, including the
  aliases the provider documents.
- A Gmail token also goes to the Gmail API at `gmail.googleapis.com`, which the
  main process calls itself to set label colours and Gmail's categories.
- A Sarv token also goes to the LLM API on Sarv's AI edge hosts and to the
  catalog API the main process calls itself. It would also go to Sarv's
  reputation service (paths under `/v1/reputation/`), but that service is not
  running yet: no build has an address for it, so the token goes to no
  reputation address. The Blocklists address is a setting the window writes,
  and it is never trusted as a destination.
- Any other address is refused with no request at all: no token is minted and
  nothing else is sent. A user who chose the reputation service gets no
  blocklist lookups and no spam reports. They do not switch to this computer's
  DNS instead.
- Requests that carry a Sarv token to the AI edge, the catalog API or the
  reputation service do not follow redirects.
- The environment variables that point Sarv's addresses at another server work
  in development builds only. A release build ignores them and logs that it did.

## Dependency advisories

`pnpm audit --audit-level=high` runs on every push and pull request
(`.github/workflows/ci.yml`, job "Dependency vulnerability scan") and **fails the
build** on a high or critical advisory. Most are fixed by bumping the direct
dependency; the rest by a `pnpm.overrides` entry in the root `package.json`,
which is how a transitive package deep in someone else's tree gets pinned to a
patched version.

A handful cannot be fixed that way. Those are listed in
`pnpm.auditConfig.ignoreCves` in the root `package.json` — the only mechanism
pnpm 8 offers — and every entry must be justified here. An undocumented entry is
a bug: the point of the gate is that nothing high-severity is silently carried.

Reviewed 2026-12-31: `pnpm audit --audit-level=high` exits 0, and
`pnpm audit --prod` finds nothing high in the packages the app ships. The ignore
list holds 22 CVEs. One is in `plist`:

- [CVE-2026-124078](https://github.com/advisories/GHSA-rwwr-mcmf-whxp) (high,
  `plist` < 5.0.1, a crafted binary property list makes `parseBinary` recurse
  until memory runs out). `electron-builder` uses 3.1.0 to write and read the
  app's own `Info.plist` while packaging; the app does not ship it. The advisory
  covers every version below 5.0.1, but 3.1.0 reads XML property lists only and
  has no binary parser. plist 5 is an ES module that `electron-builder` 26 was
  not written for, so it is not forced on it.
  `apps/desktop/test/unit/scripts/plist-advisory.test.ts` fails if the installed
  version gains a binary parser while it is still below 5.0.1. **Remove the
  entry** when `electron-builder` moves to plist 5.0.1 or later.

The other 21 are all in `tar` 7, published between 1 and 7 December 2026:
[CVE-2026-140118](https://github.com/advisories/GHSA-343g-5v7x-x325),
[CVE-2026-140119](https://github.com/advisories/GHSA-5qxq-cgm8-6j7r),
[CVE-2026-140229](https://github.com/advisories/GHSA-9239-v992-p74f),
[CVE-2026-140230](https://github.com/advisories/GHSA-xm6h-2993-3ch9),
[CVE-2026-140231](https://github.com/advisories/GHSA-9hmx-4f52-v64x),
[CVE-2026-140234](https://github.com/advisories/GHSA-wpwg-r92p-fjjh),
[CVE-2026-140235](https://github.com/advisories/GHSA-rgjp-p5j7-w36x),
[CVE-2026-140236](https://github.com/advisories/GHSA-qv2w-fc3h-pm27),
[CVE-2026-140238](https://github.com/advisories/GHSA-mpg7-vg3p-wc3m),
[CVE-2026-140239](https://github.com/advisories/GHSA-ffhw-4r4q-5cwv),
[CVE-2026-140240](https://github.com/advisories/GHSA-7c32-79xj-j3jp),
[CVE-2026-140241](https://github.com/advisories/GHSA-72fp-85cc-g945),
[CVE-2026-140244](https://github.com/advisories/GHSA-mhqm-9wj8-w7r4),
[CVE-2026-140245](https://github.com/advisories/GHSA-jmj2-9c5q-vw73),
[CVE-2026-140246](https://github.com/advisories/GHSA-hqgx-p3r3-2cfg),
[CVE-2026-140247](https://github.com/advisories/GHSA-gvrf-jx37-rjv5),
[CVE-2026-140248](https://github.com/advisories/GHSA-6wwr-g865-f46r),
[CVE-2026-140249](https://github.com/advisories/GHSA-4pf9-5fpx-xmr6),
[CVE-2026-140250](https://github.com/advisories/GHSA-3wwj-8j6r-q339),
[CVE-2026-140251](https://github.com/advisories/GHSA-98v3-7xjr-fg83) and
[CVE-2026-140252](https://github.com/advisories/GHSA-25mm-r35j-6hgm). They cover
symbolic links that escape the extraction folder, PAX headers that rename or
resize an entry, and archives that exhaust memory or never finish (the three
added on 2026-12-19: a link path that makes extraction quadratic until the heap
runs out, twice, and a decompression-ratio bypass). Every one is fixed only in
tar 8, a rewrite with a new API.

- **The app's own tar is fixed.** The desktop app unpacks extension archives with
  tar (`extension-marketplace.ts`, and `scripts/prefetch-default-extensions.mjs`
  when the build seeds the default extensions), and now requires tar 8.2.3.
- **What still has tar 7 is build tooling.** `electron-builder` (through
  `app-builder-lib`, `^7.5.7` in its latest release, 26.18) and `node-gyp` 12
  require tar 7 and call its stream API, so forcing tar 8 on them would break
  the build. node-gyp 13.2 has moved to tar 8, but `@electron/rebuild` (4.2.1,
  its latest) still requires node-gyp `^12.2.0`. Both are desktop devDependencies and neither ships
  in the app. `app-builder-lib` packs the project's own build output and unpacks
  the tool archives `electron-builder` downloads for itself. `node-gyp` unpacks
  the Node and Electron headers, which it checks against their published
  SHA-256 sums. A `tar@7` override keeps them on 7.5.24, which fixes the one
  advisory 7.x did get a fix for,
  [GHSA-ph3c-p786-j4rp](https://github.com/advisories/GHSA-ph3c-p786-j4rp).
- **The ignore list applies to every path, the app's own included,** so the gate
  would no longer catch the app going back to tar 7. A unit test takes that job:
  `apps/desktop/test/unit/electron/services/extension-archive-tar.test.ts` fails
  if the tar that the installer or the seed script loads, or the desktop
  package's declared range, is older than 8.2.1, the first with every tar
  advisory of December 2026 fixed.
- **Remove these entries** when `electron-builder` and `@electron/rebuild` move
  to tar 8.
  The non-blocking full report in CI shows them until then.

Fixed by upgrading on 2026-12-31, published in the night before:

- `js-yaml` 3 and 4:
  [GHSA-2xrw-5p2q-h55j](https://github.com/advisories/GHSA-2xrw-5p2q-h55j)
  (high, a crafted document of about a megabyte uses up the memory), by
  `js-yaml@3` ^3.15.3 and `js-yaml@4` ^4.3.3 overrides. In the app only
  `electron-updater` uses it, for the update settings inside the app and the
  version files of Sarv Inbox's own GitHub releases, never for anything from
  mail. The other copies belong to build and test tools.
- `ws` 7 and 8, none of them in the desktop app (React Native, Metro and
  `happy-dom`, which runs the renderer tests):
  [GHSA-w7p6-25gg-jppr](https://github.com/advisories/GHSA-w7p6-25gg-jppr),
  [GHSA-rx28-c24h-x234](https://github.com/advisories/GHSA-rx28-c24h-x234),
  [GHSA-8862-65x6-997w](https://github.com/advisories/GHSA-8862-65x6-997w) and
  [GHSA-25qv-j4h4-x525](https://github.com/advisories/GHSA-25qv-j4h4-x525)
  (high, the other end of a connection can stop the process or use up its
  memory), by `ws@7` ^7.5.16 and `ws@8` ^8.23.4 overrides.

Fixed by upgrading on 2026-12-30, in packages the app ships. None of the high
ones could be reached in 1.6.0 and earlier:

- `domutils` < 4.1.0:
  [GHSA-42h4-gpjh-8xhf](https://github.com/advisories/GHSA-42h4-gpjh-8xhf) and
  [GHSA-67qx-9g9r-35qr](https://github.com/advisories/GHSA-67qx-9g9r-35qr)
  (high, excessive CPU use in `removeSubsets()` and `getFeed()`), and four
  moderate ones about deeply nested documents in its search and text functions.
  `htmlparser2` 10, which reads mail for `html-to-text` and
  `@sarv-in/mailguard`, brings domutils 3 along and only hands its functions on;
  nothing in the app or in those packages calls them. No 3.x has the fix, so an
  override puts every copy on domutils 4, which `htmlparser2` 12 (under
  `sanitize-html`) already used. **Drop the override** when `html-to-text` and
  mailguard move to an `htmlparser2` that requires domutils 4 itself.
- `tar` 8:
  [GHSA-qxp6-2fh7-hvwj](https://github.com/advisories/GHSA-qxp6-2fh7-hvwj)
  (high, < 8.1.5, a gzip input that breaks off partway throws outside the call
  and ends the process) and
  [GHSA-q6pp-gp3x-fc7h](https://github.com/advisories/GHSA-q6pp-gp3x-fc7h)
  (high, < 8.1.4, `arrayBuffer()` of an entry returns memory around it), and
  lower ones up to 8.2.1. The installer and the seed script unpack a complete
  file whose SHA-256 the registry pins, never a stream, and read no entry's
  bytes themselves. They unpack no links either, which
  [GHSA-4fq2-59rh-c7cw](https://github.com/advisories/GHSA-4fq2-59rh-c7cw)
  (moderate) needs. Unpacking 600 damaged archives from a file with 8.1.0 threw
  outside the call in none; from a stream that failed, in all 600.
- `sanitize-html` < 2.18.2:
  [GHSA-8g6g-w2rq-xcmc](https://github.com/advisories/GHSA-8g6g-w2rq-xcmc)
  (moderate, a `javascript:` address set through an SVG animation). The app
  shapes mail for the AI with it, allows no SVG there, and never shows the
  result. It is held on 2.18.x: 2.19 stops reading a message at 1,000 nested
  elements, which would cut mail short without a word.
- `semver`:
  [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)
  (moderate, a slow regular expression in range parsing), by `semver@5`,
  `semver@6` and `semver@7` overrides. In the app only `electron-updater` uses
  it, to compare versions, and reads no ranges with it.

The same day, in tooling the app does not ship: `postcss-selector-parser` 6.1.6
and 7.1.8 for
[GHSA-67xj-gfww-g738](https://github.com/advisories/GHSA-67xj-gfww-g738), and
`glob` 13.0.7 for
[CVE-2026-118773](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4), which had
no 13.x fix before (both moderate).

Fixed by upgrading earlier, all in tooling the desktop app does not ship. On
2026-12-22:
[GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84)
(high, `parse5` < 8.1.1, two low surrogates in a row throw), used only by the
desktop tests, is fixed by requiring 8.1.1.
[GHSA-f27v-pv5m-c5g6](https://github.com/advisories/GHSA-f27v-pv5m-c5g6)
(high, `http-cache-semantics` < 4.3.0, `Vary` wildcards match wrongly), used by
`electron-builder` to download its own tools, is fixed by an override to ^4.3.0.
On 2026-12-19:
[GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)
(critical, `vite` 8.3.0–8.3.6, a dev server exposed to the network permits
remote code execution), used for the dev server, the test runner and the
renderer build, is fixed by `vite@8` ~8.3.8 (the patch release, not 8.4). On
2026-12-03:
[GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)
(critical, `cross-spawn` < 7.1.0, command injection when spawning a batch file
on Windows), used by React Native's debugger, ESLint and `electron-builder`, is
fixed by `cross-spawn@7` ^7.1.2.
[GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)
(high, `ws`, unbounded automatic pong replies) was fixed by `ws@7` ^7.5.14 for
React Native and Metro, and by `ws@8` ^8.23.1 for `happy-dom`, which runs the
renderer tests.
[GHSA-6jpm-p5cq-9q44](https://github.com/advisories/GHSA-6jpm-p5cq-9q44)
(moderate, `terser` < 5.51.3, which Metro uses) is fixed by `terser@5` ^5.51.4.

Reviewed 2026-11-19: `pnpm audit --audit-level=high` exited 0 with **no ignore
list**. The list had been emptied because GitHub withdrew both advisories it
held:

- [CVE-2026-93748](https://github.com/advisories/GHSA-ch52-4w7c-c8xp),
  `http-cache-semantics` <= 4.2.0, withdrawn 2026-10-28. It was reached only
  through the build tool `electron-builder`.
- [CVE-2026-93687](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm),
  `braces` <= 3.0.3, withdrawn 2026-10-23. It was reached only through
  tooling (ESLint, Tailwind, Metro, Jest).

[GHSA-fc5q-39xc-vjpf](https://github.com/advisories/GHSA-fc5q-39xc-vjpf)
(`picomatch` <= 4.0.7, high, no fixed version) failed the gate until GitHub
withdrew it on 2026-11-18, so no entry was added for it. If a withdrawn advisory
is ever reinstated, the gate fails again and it is reviewed here like any other.

The one advisory in a package the app ships was fixed by upgrading:
[GHSA-474x-hrwr-fgx4](https://github.com/advisories/GHSA-474x-hrwr-fgx4)
(low, quadratic CPU when scanning unterminated stop-node tags) in
`fast-xml-parser` <= 5.11.2, which reads the text of office attachments for the
Inbox Agent. The app configures no stop nodes, so 1.4.11 and earlier never ran
the affected code; the dependency and its override now require 5.12.0 or later.

Moderate, no fixed version these tools accept (below the gate, so not in
`ignoreCves`; listed so the full report holds no surprises):

- [CVE-2026-137196](https://github.com/advisories/GHSA-qxr8-q827-836c),
  `glob` 13.0.5 to 14.0.5 (`ignore` patterns skip the brace-expansion limit).
  Fixed only in 14.0.6. 13.0.7 comes from `@electron/asar` and
  `@sentry/vite-plugin`, both desktop devDependencies used while packaging.
  They walk the project's own build output, with patterns from the build
  configuration.
- [CVE-2026-118764](https://github.com/advisories/GHSA-g3hv-75wg-m249),
  `minimatch` 7.0.0 to 11.0.0 (denial of service through globparts
  amplification). Fixed only in 11.0.1. 9.0.9 comes from `@typescript-eslint`
  6 (lint) and `electron-builder` → `@electron/universal`; 10.2.6 from
  `@electron/asar`, `electron-builder` → `app-builder-lib` and
  `@sentry/bundler-plugins`. Every pattern is one the project's own build or
  lint configuration supplies; none comes from mail or the user. The same
  versions also have
  [CVE-2026-140006](https://github.com/advisories/GHSA-c859-jr93-m5j4)
  (7.4.0 to 11.0.7, `minimatch.escape()` output can match more or less than the
  text; fixed only in 11.0.8). These tools escape no text from mail or the user.
- `tar` 7, fixed only in 8.0.0 to 8.2.1. Only the build tools' tar 7.5.24 has
  them, for the reasons given for the high tar advisories above:
  [CVE-2026-140237](https://github.com/advisories/GHSA-p96f-8xj2-g85p) (a PAX
  size applied again to a later entry) and, published on 29 and 30 December 2026,
  [CVE-2026-161993](https://github.com/advisories/GHSA-fv35-hr65-fh5c),
  [CVE-2026-162093](https://github.com/advisories/GHSA-5vw7-xqq4-x9hg) (both
  quadratic CPU use),
  [CVE-2026-162097](https://github.com/advisories/GHSA-8282-h5g3-523j),
  [CVE-2026-162099](https://github.com/advisories/GHSA-844h-fxvq-x544),
  [CVE-2026-162100](https://github.com/advisories/GHSA-p4w4-63wp-74wq),
  [CVE-2026-162101](https://github.com/advisories/GHSA-5mp5-f8vr-fwgg) and
  [CVE-2026-162102](https://github.com/advisories/GHSA-qm2x-gh7j-rqqf) (archives
  that another tar reads differently). Four more of these are rated low:
  [CVE-2026-161970](https://github.com/advisories/GHSA-q375-c72j-q2hj),
  [CVE-2026-162021](https://github.com/advisories/GHSA-2h56-6pjq-xv8m),
  [CVE-2026-162094](https://github.com/advisories/GHSA-9pfw-68pj-348w) and
  [CVE-2026-162095](https://github.com/advisories/GHSA-hjrx-998g-jwmr).

Forcing any of them onto its new major line would be an incompatible
major-version override on those tools. None of these packages is in the shipped
app.

The 2026-10-12 review also listed two moderates that are now gone:
[CVE-2026-97058](https://github.com/advisories/GHSA-hp3w-g68c-fv3c)
(`sprintf-js`) was withdrawn on 2026-10-22, and
[CVE-2026-104844](https://github.com/advisories/GHSA-rj75-hqrm-r3gf)
(`postcss-selector-parser`) gained a 6.x fix, 6.1.5, which the
`postcss-selector-parser@6` override already requires.

The previous Vite exception (`CVE-2026-53571`) was removed: the desktop now
uses Vite 8. The two `image-size` exceptions (`CVE-2025-71329` and
`CVE-2025-71330`) were also removed. The scoped `metro@0.83` override updates
that bundler to 0.83.8, which [replaces the `image-size` dependency with
vendored parsers](https://github.com/react/metro/releases/tag/v0.83.8);
the other Metro line already omits it. No `image-size` package remains in the
lockfile, and no incompatible major-version override is imposed on its consumers.

The CI job prints the full unfiltered report as a separate non-blocking step, so
an ignored advisory getting a fix — or a new path appearing for one — is visible
in the log rather than hidden by the ignore list.
