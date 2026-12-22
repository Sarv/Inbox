# Releasing Sarv Inbox

Cutting a release is one command. Everything else — building macOS, Linux and
Windows, signing, notarizing, publishing — happens in GitHub Actions.

```bash
./scripts/release.sh minor      # or patch / major / an explicit 1.5.0
```

That bumps the version, writes the changelog from your commits, commits, tags,
and pushes. Pushing the tag starts
[`.github/workflows/release.yml`](../.github/workflows/release.yml), which
publishes the release with every artifact attached and marks it **Latest** —
once the test suite and every per-platform check have passed. There is no
manual publish step.

---

## Why the build is not local

The app has two compiled native addons — `better-sqlite3` and `lzma-native` —
and **a native addon can only be built on the platform it will run on.** There
is no flag that changes this.

The previous release script ran `electron-builder --win` and `--linux` on a Mac
after rebuilding the addons for macOS. Those artifacts shipped a darwin `.node`
and would have crashed on launch for every Linux and Windows user. Both lines
ended in `|| echo`, so the failure printed a warning and the script carried on
to publish. Do not reintroduce that pattern.

macOS is the single exception to the per-platform rule: Xcode ships both the
arm64 and x64 SDKs, so one macOS runner legitimately produces both Mac arches.
It then merges them: `--mac --universal` packs each arch and `lipo`s the two
into one *universal* binary — a single file carrying both instruction sets, from
which macOS picks the matching slice at launch. The `.dmg` people download is
that universal build. The `.zip`s auto-update downloads are not: there is one
per arch, because a universal binary diffs badly — the arm64 slice's code
signature sits in the middle of the file, so every release re-sent the whole
x64 half and a Mac update cost ~97 MB where Windows cost ~12 MB. (A universal
zip also never reached Intel Macs: electron-updater treats any file name
containing `arm64` as Apple Silicon only.) The merge is strict and
refuses to reconcile files that differ between the arches, which is why
`build.files` excludes node-gyp's `obj/` and `.deps/` intermediates; the release
workflow then reads the Mach-O fat header of every packaged `.node` to prove
both slices actually survived.

## What a release produces

| Runner | Artifacts |
| --- | --- |
| `macos-latest` | one universal `.dmg` (arm64 + x64) for downloads, plus an arm64 `.zip` and an x64 `.zip` for auto-update, all signed and notarized |
| `ubuntu-latest` | `.deb`, `.rpm`, `.AppImage` — x64 |
| `ubuntu-24.04-arm` | the same three — arm64 |
| `windows-latest` | one NSIS installer `.exe` carrying x64 + arm64 — Authenticode-signed once Windows signing is switched on (see below) |

`.deb` covers Debian, Ubuntu, Mint and Pop!\_OS; `.rpm` covers Fedora, RHEL and
openSUSE; the AppImage runs on anything else without installing.

The legs themselves (runner, electron-builder arguments, what is smoke-launched)
are `RELEASE_MATRIX` in `scripts/lib/release-plan.mjs`; release.yml's plan job
hands them to the build job. A release can leave Windows out: see "Releasing
without Windows" below.

Every artifact ships the Electron runtime named by the **exact** `"electron"`
pin in `apps/desktop/package.json`, the same one dev and the tests run.
electron-builder derives it from that pin, which is why it is not a `^` range
(electron-builder refuses one) and why there is no `build.electronVersion`. A
stale `electronVersion: 43.2.0` made every release built after the move to
Electron 44 (2026-09-26) ship Electron 43.2.0.
`apps/desktop/test/unit/scripts/electron-version-pin.test.ts` fails if the
config, the pin, the installed Electron and electron-builder's own resolver
ever disagree.

> **Linux arm64 needs the free arm runners, which require the repository to be
> public.** While the repo is private that matrix entry fails; either make the
> repo public first (see [GITHUB-SETUP.md](./GITHUB-SETUP.md)) or drop the
> `linux-arm64` entry from `RELEASE_MATRIX` (`scripts/lib/release-plan.mjs`)
> until you do.

## One-time setup

### 1. Release secrets (repository secrets, the `release` environment)

Every secret the release reads is a **repository-level** Actions secret
(Settings → Secrets and variables → Actions → *Repository secrets*). That is
the owner's decision, and they stay there (CASA 6.7.1). `release.yml` puts the
two jobs that read secrets — `build` (signing, notarization, the inlined app
values, the Sentry upload; also the Windows KMS token) and `publish` (the
update-manifest and GPG signatures) — under `environment: release`, a GitHub
**Environment** whose one deployment rule admits only `v*` tags. The
environment holds **no secrets of its own**: a job in an environment falls
back to the repository secret of the same name, which is how both jobs get
theirs.

What that gives, and what it does not:

- **Which refs can run the jobs that read secrets.** A run from a branch, a
  manual run started from a branch, or a pull request is refused by the
  environment before `build` or `publish` starts (step 5). Repository
  administrators can bypass the rule.
- **Not who can read the secrets.** A repository secret is readable by any
  workflow run in this repository, so a workflow pushed to any branch by an
  account with write access could read every one of them (section 1c, "What
  the secrets are protected by"). Pull requests from forks get none: no
  workflow runs on `pull_request_target`.
- **Which committed workflows use them.** Only `release.yml`'s `build` and
  `publish` jobs reference a secret; the test-suite jobs read none and stay
  outside the environment.
  `apps/desktop/test/unit/scripts/release-environment.test.ts` fails if a job
  that reads a secret is outside the environment, if any other workflow reads
  one, or if this page stops listing one the workflow reads. It checks the
  committed files; it is not an access control.

Moving the secrets into the environment (each re-entered as an environment
secret, then the repository copy deleted) would put reading them behind the
tag rule too. That is not done: the release secrets are repository secrets by
decision. **Do not delete a repository secret.** The jobs read them, a release
built without one ships without what it provides (no Gmail sign-in, an
unsigned app, a failed publish), and a lost `UPDATE_SIGNING_KEY` means no
installed copy accepts an update again.

**Setup** (a repository admin; nothing here can be done from the workflow).
Done for Sarv/Inbox; kept for rebuilding it. An environment with a tag rule
needs a public repository, or GitHub Pro / Team / Enterprise for a private
one (required reviewers on a private repository need Enterprise); check the
plan first.

1. **Create the environment, tags `v*` only.** Settings → Environments → New
   environment → `release`. Under *Deployment branches and tags* choose
   *Selected branches and tags* → *Add deployment branch or tag rule* →
   *Ref type: Tag*, pattern `v*`. Add no branch rule and no environment
   secret. Optionally add *Required reviewers* for a human gate before the
   build and publish jobs run (a reviewer then approves the build legs and,
   later, the publish job); it does not stop another workflow from reading a
   repository secret. Or from a terminal:

   ```bash
   gh api -X PUT repos/Sarv/Inbox/environments/release \
     --input - <<<'{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
   gh api -X POST repos/Sarv/Inbox/environments/release/deployment-branch-policies \
     -f name='v*' -f type=tag
   ```

2. **Set every secret at repository level.** These are exactly the names
   `release.yml` reads — do not rename any (where each value comes from is in
   the tables below):

   | Job | Secrets |
   | --- | --- |
   | `build` | `APPLE_CERTIFICATE_P12`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`, `SARVINBOX_GOOGLE_CLIENT_ID`, `SARVINBOX_GOOGLE_CLIENT_SECRET`, `SARVINBOX_MICROSOFT_CLIENT_ID`, `SARVINBOX_SENTRY_DSN`, `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_AUTH_TOKEN` |
   | `publish` | `UPDATE_SIGNING_KEY`, `GPG_SIGNING_KEY`, `GPG_PASSPHRASE` |

   Settings → Secrets and variables → Actions → *Repository secrets* → *New
   repository secret*, or `gh secret set <NAME> --repo Sarv/Inbox` (it
   prompts, so the value stays out of your shell history). The organization's
   audit log records who created, updated or removed each one, and when.

3. **Keep the environment empty.** `gh secret list --env release --repo Sarv/Inbox`
   prints nothing. An environment secret of the same name would win over the
   repository one in `build` and `publish`, so a copy left there silently
   decides what a release is signed or built with.

4. **Google Cloud: nothing to change.** With an environment, GitHub's OIDC
   token carries `sub` = `repo:Sarv/Inbox:environment:release` instead of
   `repo:Sarv/Inbox:ref:refs/tags/vX.Y.Z`. The Windows signing provider's
   attribute condition never reads `sub`: it checks `repository_id`,
   `repository_owner_id`, `event_name == 'push'`, `ref_type == 'tag'`,
   `ref.startsWith('refs/tags/v')`, `workflow_ref.startsWith('Sarv/Inbox/.github/workflows/release.yml@refs/tags/v')`
   and `runner_environment`, and an environment leaves every one of those
   claims as it was. The service account's `workloadIdentityUser` binding is
   on `attribute.repository_id`, not on the subject, so it still matches.
   Only `google.subject` (mapped from `sub`) changes, which is what the KMS
   audit log shows as the caller: it now reads `…/subject/repo:Sarv/Inbox:environment:release`
   for every release, so match signing calls to releases by time (see
   "If the key or a token is compromised" in WINDOWS_SIGNING.md). *Optional
   tightening, only after a release has run from the environment:* also
   require the environment in the condition, so a KMS token is minted only for
   a job the environment admitted — add
   `attribute.environment=assertion.environment` to `--attribute-mapping` and
   `&& assertion.environment == 'release'` to `--attribute-condition` with
   `gcloud iam workload-identity-pools providers update-oidc sarv-inbox-tags`
   (the full strings are in "Workload Identity Federation for GitHub" in
   WINDOWS_SIGNING.md). Doing that BEFORE the workflow change ships would stop
   Windows signing.

5. **Re-running a release by hand** (Actions → Release → Run workflow) must be
   started **from the tag**: in *Use workflow from*, switch to *Tags* and pick
   `vX.Y.Z` (and enter the same tag). Started from `main`, the run's ref is a
   branch, the environment refuses it, and the build and publish jobs fail
   before they start — no secret is handed out.

The rest of this section says where each secret's value comes from.

#### Windows code signing (no secrets)

Windows signing needs **no GitHub secret**. The key lives in Google Cloud KMS
and the release job reaches it with a one-hour token from Workload Identity
Federation; what it needs to know is committed in
`apps/desktop/build/windows-signing.json`. It is **dormant until the
certificate chain `apps/desktop/build/windows-signing-chain.pem` is committed**
(together with `publisherNames`, the certificate's CN):
until then the Windows build is unsigned, exactly as before, and the release log
says so with a warning. From the moment the chain is committed it is
**fail-closed** — a release that cannot sign every Windows binary, or whose
signatures do not verify, fails rather than ships. And once a signed release
is published, every later release is checked against what that release pins
(the `windows-signing.json` of the release marked Latest), so reverting the
switch-on cannot ship an unsigned build either. Setup, the switch-on
checklist and the Google Cloud runbook are in
[WINDOWS_SIGNING.md](./WINDOWS_SIGNING.md).

#### macOS signing and notarization

Without these the macOS build **fails**: the workflow refuses to build an
unsigned macOS release (one that Gatekeeper would block on every user's Mac),
and since publishing waits for every platform, no release is published at all
until they are set.

| Secret | How to get it |
| --- | --- |
| `APPLE_CERTIFICATE_P12` | base64 of your Developer ID Application `.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | the password you set when exporting the `.p12` |
| `APPLE_ID` | the Apple ID that owns the Developer account |
| `APPLE_APP_SPECIFIC_PASSWORD` | generate at <https://appleid.apple.com> → Sign-In and Security → App-Specific Passwords |
| `APPLE_TEAM_ID` | Apple Developer → Membership (e.g. `LV54AA5562`) |

To produce the base64 value — note `pbcopy`, so the certificate never lands in
a file or your shell history:

```bash
base64 -i ~/Downloads/sarv-developerID-application.p12 | pbcopy
```

Paste that as the secret value. `CSC_LINK` accepts base64 directly, so the
certificate is never written to the runner's disk.

#### Application secrets

The build inlines these at build time (`apps/desktop/vite/build-defines.ts`).
The OAuth values go into the **main-process bundle only**; of these, the
renderer gets just the Sentry DSN, and the renderer build fails if it ever
contains the client secret (`vite/forbid-secrets-in-renderer.ts`). **Without them the
published app has no Gmail sign-in and no crash reporting**. It builds and runs
fine, so this failure is invisible until a user tries to sign in.

| Secret | Effect if missing |
| --- | --- |
| `SARVINBOX_GOOGLE_CLIENT_ID` | Gmail OAuth unavailable |
| `SARVINBOX_GOOGLE_CLIENT_SECRET` | Gmail OAuth unavailable |
| `SARVINBOX_SENTRY_DSN` | no crash reports from released builds |
| `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_AUTH_TOKEN` | stack traces stay minified (optional) |

> The Google client secret is inlined into the main-process bundle inside
> `app.asar`, so anyone who unpacks the app can read it. Google's installed-app
> guidance says such a secret cannot be kept confidential, so treat it as
> extractable once you ship. It is kept out of the renderer, which shows web
> content, so it is never handed to a page. Use a client dedicated to the
> desktop app, never one shared with a web property.

#### Release signing secrets (required — a release fails without them)

Every release is signed twice in the `publish` job (CASA M-3). Both fail closed:
with a secret missing or wrong, **nothing is published**.

| Secret | What it signs | Checked against |
| --- | --- | --- |
| `UPDATE_SIGNING_KEY` | `update-manifest.json` — every artifact's sha512. The installed app refuses any update whose files aren't in a manifest signed by this key. | `apps/desktop/build/update-signing-keys.json` (public key shipped in the app) |
| `GPG_SIGNING_KEY`, `GPG_PASSPHRASE` | `SHA256SUMS` → `SHA256SUMS.asc`, for verifying downloads by hand | the fingerprint pinned in `release.yml` (`97EA7E45F5EF280A9EF4B72F99955D8F79A76EF2`); public key at `docs/release-signing-key.asc` |

`UPDATE_SIGNING_KEY` is an Ed25519 private key in PKCS#8 PEM; paste the whole
file (`-----BEGIN PRIVATE KEY-----` … `-----END PRIVATE KEY-----`).
`GPG_SIGNING_KEY` is the ASCII-armoured secret key (`gpg --armor
--export-secret-keys <fingerprint>`).

> **Back up both private keys offline (password manager or hardware).** Losing
> `UPDATE_SIGNING_KEY` means every installed copy refuses every future update —
> users would have to reinstall by hand. It must never be committed or put
> anywhere but the GitHub secret and the backup.

**Rotating the update key** (planned, or after a suspected leak):

1. Generate a new key pair; add the new PUBLIC key to the `ed25519` list in
   `apps/desktop/build/update-signing-keys.json` (keep the old one).
2. Release with the OLD key still in the secret. Installed copies verify it with
   the old key and receive an app that trusts both.
3. Switch `UPDATE_SIGNING_KEY` to the new key; a later release can drop the old
   public key. After a leak, do step 2 immediately and treat any release signed
   in between as suspect.

### 1b. Your local `.env` vs. release secrets

Your `.env` is **not** what CI builds from — it is gitignored and never leaves
your machine. Only these of its keys have to be entered as repository
secrets (section 1); the rest are deliberately not needed:

| Local `.env` key | Add as a secret? | Why |
| --- | --- | --- |
| `SARVINBOX_GOOGLE_CLIENT_ID` | Yes | inlined into the main-process bundle (never the renderer); no Gmail sign-in without it |
| `SARVINBOX_GOOGLE_CLIENT_SECRET` | Yes | same |
| `SARVINBOX_SENTRY_DSN` | Yes | no crash reports without it |
| `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_AUTH_TOKEN` | Optional | only for symbolicated stack traces |
| `SARVINBOX_SARV_CLIENT_ID` | No | `oauth-service.ts` falls back to `SARV_PRODUCTION_CLIENT_ID`, which is what a distributed build must use |
| `SARVINBOX_SARV_*_BASE_URL` | No | dev-only overrides; production defaults are compiled in |
| `SARV_LOG_LEVEL` | No | a local debugging knob |

Set them without putting a value in your shell history — `gh` reads the value
from stdin or prompts for it:

```bash
gh secret set SARVINBOX_GOOGLE_CLIENT_ID --env release --repo Sarv/Inbox        # prompts
base64 -i ~/Downloads/sarv-developerID-application.p12 \
  | gh secret set APPLE_CERTIFICATE_P12 --env release --repo Sarv/Inbox
gh secret list --env release --repo Sarv/Inbox
```

Uploading the whole `.env` is not dangerous — `release.yml` passes only the
secrets it names onto the build, so anything else is stored but never reaches a
workflow. It is still worth being deliberate: every stored secret is one more
thing a compromised workflow could print, and a dev-only value sitting in the
list invites someone later to wire it into the build, which would point a
released app at a development endpoint.

### 1c. What the secrets are protected by

- Secrets are encrypted at rest and **write-only** — nobody, including you, can
  read one back through the UI or API. Values are masked in logs.
- **Pull requests from forks get no secrets at all.** That is why the repo can
  be public: a drive-by PR cannot reach the signing certificate. Never add a
  `pull_request_target` workflow, which is precisely the hole that removes this
  protection.
- **Anyone with write access can read a secret** by pushing a workflow that
  prints it. Write access IS secret access, so keep the writer list small and
  require review on `.github/workflows/**`; see
  [GITHUB-SETUP.md](./GITHUB-SETUP.md).
- The release runs on a `v*` tag push, so restrict who can create those tags
  (the tag ruleset in GITHUB-SETUP.md). The `release` **Environment** lets
  only a run from a `v*` tag start the `build` and `publish` jobs (section 1),
  but the secrets are repository secrets, which it does not guard: push
  access to any branch still reaches them (the point above). Required
  reviewers on the environment add a human approval before those two jobs
  run; they do not stop another workflow from reading a repository secret.
- Turn on **Settings → Code security**: secret scanning and push protection are
  free on public repos and block a credential from being committed in the first
  place.

What each secret is worth if it leaks, and what to do:

| Secret | Exposure | If leaked |
| --- | --- | --- |
| `APPLE_CERTIFICATE_P12` + password | Lets anyone sign software as you | Revoke the certificate in Apple Developer immediately |
| `APPLE_APP_SPECIFIC_PASSWORD` | Notarization only, tied to your Apple ID | Revoke at appleid.apple.com |
| `SENTRY_AUTH_TOKEN` | Can write releases/sourcemaps to the Sentry org | Rotate; scope it to this project only |
| `SARVINBOX_GOOGLE_CLIENT_SECRET` | **Extractable** once shipped: it is inlined into the main-process bundle in `app.asar` (the renderer build refuses to contain it) | Nothing a release can undo; rotate the desktop client's secret in Google Cloud and cut a release if it is abused. Never reuse a web client here |
| `SARVINBOX_SENTRY_DSN` | Public by design (client-side) | Nothing |
| *(no secret)* Windows signing: the one-hour Google token minted in the Windows job | Can sign anything with the Authenticode key for up to an hour; nothing else. Those signatures are timestamped, so they **stay valid indefinitely**: the token expiring, the certificate expiring and disabling the key do not end them | Disable the key version in Cloud KMS (stops all signing at once); **cut GitHub's path in** (disable the Workload Identity provider, or remove the service account's `workloadIdentityUser` binding) until the cause is found; find the first signing call in the KMS audit log you cannot account for; **ask Sectigo to revoke the certificate with a revocation date before that first bad signature**; **re-key** (a new KMS key version or key, attestation and CSR; for a new key, move the signer binding to it) and update `kms.keyVersion` and `publicKeySha256` to match; **get a new certificate** for the new key with the same CN. Details: "If the key or a token is compromised" in WINDOWS_SIGNING.md |

### 2. Allow the release to push

`scripts/release.sh` pushes the version-bump commit to `main`, which branch
protection will block. Pick one:

- **Give maintainers bypass** (simplest). In the `main` ruleset, add your
  maintainers team to **Bypass list**. Everyone else still needs a reviewed PR.
- **Or route it through a PR** (stricter, and the better default):
  `./scripts/release.sh minor --pr` pushes a `release/vX.Y.Z` branch and opens a
  PR, holding the tag locally. After the PR is approved and merged,
  `git push origin vX.Y.Z` starts the build.

Branch protection does not cover tags, so the tag push works either way — but a
`v*` tag ruleset does, and [GITHUB-SETUP.md](./GITHUB-SETUP.md) sets one up so
that only maintainers can start a release. Configure both there; this page
assumes it is done.

### 3. Check Actions permissions

**Settings → Actions → General → Workflow permissions** → *Read repository
contents and packages permissions*. The workflow grants `contents: write` to the
publish job only, so the default can stay read-only.

## Cutting a release

```bash
git checkout main && git pull
./scripts/release.sh minor
```

The script refuses to run if the tree is dirty, if you are not on `main`, if
`main` is behind origin, or if the tag already exists — each of those is a
failure that is expensive to undo once a tag is pushed.

It shows you the generated changelog entry and waits. **Edit `CHANGELOG.md` at
that prompt** — generated bullets are commit subjects, which describe the change
to a reviewer, not to someone deciding whether to upgrade. The edit lands in the
release commit.

Then watch the run:

```bash
gh run watch --repo Sarv/Inbox
```

When it finishes, the release is already **published and Latest** at
<https://github.com/Sarv/Inbox/releases>. If any job fails, nothing is
published.

Publishing is not just a listing: it is what hands the update to every installed
copy, which will download and apply it on its own within the hour. See
"Auto-update" below — pushing the tag is effectively clicking publish.

> The repository has no `v*` tag yet, so the **first** release generates notes
> spanning the entire history — hundreds of bullets. Trim it hard at the prompt;
> `CHANGELOG.md` already documents 1.1.0 by hand, and that entry is the model to
> follow.

## Releasing without Windows

The Windows installer is signed with a key in Google Cloud KMS (see
[WINDOWS_SIGNING.md](./WINDOWS_SIGNING.md)). When that key cannot be reached,
macOS and Linux need not wait: a committed switch,
`.github/release-platforms.json`, leaves Windows out of a release.

```json
{
  "skip": {
    "windows": "Why, in one line: it is printed in the release run."
  }
}
```

`"skip": {}` builds every platform. Only `windows` can be skipped, and only
with a reason; anything else in the file stops the release at its first job.
The file is read from the **tag**, so the choice goes through a pull request
like any other change, and a tag cut from a tree without it builds Windows
again.

With Windows skipped, a pushed tag:

- **never builds the Windows leg.** The plan job hands the build job only the
  macOS and Linux legs, so nothing unsigned is ever made. Every other check
  (the test suite, the sandbox-escape test, every per-platform check and smoke
  launch, the signed update manifest, the GPG-signed `SHA256SUMS`) runs as
  usual.
- **refuses any Windows file that reaches publish** (`.exe`, its blockmap,
  `latest.yml`, or another Windows package): `release-plan.mjs
  check-artifacts` runs in place of the installer signature check, before the
  manifest is signed.
- **keeps the cross-release latch.** In place of the usual check against the
  Latest release, `windows-signing.mjs status --windows-skipped` requires
  `apps/desktop/build/windows-signing.json` to pin **exactly** the
  `publisherNames` the Latest release pins. This release becomes Latest, and
  the next release's latch reads its file: an emptied list would let the next
  release ship unsigned, and a name added here never reached any Windows
  install. So the next Windows release must still be signed under the name
  installs trust. Change publisher names only in a release that ships Windows.
- **publishes** a release with no Windows files and the CHANGELOG notes as
  usual. Say in the version's notes that Windows is not in it, and when it
  will be.

Gating fails closed: only an explicit `false` from the plan job takes the
skip-mode checks. Anything else runs the Windows checks, which then find no
installer and stop the release.

**What Windows users see meanwhile.** Installed Windows copies look for
`latest.yml` in the Latest release. It is not there, so their hourly
background check fails quietly: `[Update] Update check failed … Cannot find
latest.yml` in `app.log`, and nothing on screen. A check the user starts
shows "Couldn't check for updates". The app's wording blames the connection,
which is not the cause here. They stay on the version they have, and the
next release that ships Windows reaches them as a normal update. The download
page offers Windows visitors the newest older release that has an installer
(see "The download page").

**To bring Windows back,** set `"skip": {}` (or delete the `windows` entry) in
the next release's tree. `apps/desktop/test/unit/scripts/release-plan.test.ts`
pins that this builds exactly the four legs a release always built.

## Auto-update: what publishing actually does

The shipped app checks GitHub Releases for this repository every hour and 30
seconds after launch, downloads a newer version in the background, and applies
it on the next ordinary quit. **File → Check for Updates...** (Help on Windows
and Linux) runs the same check on demand and offers *Install and Relaunch*.

These things make that work, and each is a way to break it:

1. **The `publish` block in `apps/desktop/package.json`.** It is what makes
   electron-builder write `latest.yml`, `latest-mac.yml` and `latest-linux.yml`
   beside the artifacts, and what gets baked into the app as `app-update.yml`.
   Remove it and the build still succeeds — it just produces an app that never
   finds an update. The metadata files are already in the workflow's upload glob;
   they are generated even though the build runs `--publish never`, because
   `never` only suppresses the *upload*.
2. **The release must be PUBLISHED, not a draft.** electron-updater cannot see
   draft releases. The workflow publishes as soon as `verify` and every `build`
   job pass, so the CI checks are the only gate: the moment the release job
   finishes, every installed copy will pick it up within the hour — there is no
   staged rollout. To hold a release back, edit it to a draft
   (`gh release edit vX --draft`) before users update.
3. **macOS updates require the build to be signed.** Squirrel.Mac validates the
   signature of the downloaded `.zip` against the running app, so an unsigned
   release installs for nobody. The macOS build therefore FAILS when
   `APPLE_CERTIFICATE_P12` is missing, rather than shipping an app that can
   never update itself again.
4. **Every update is checked against the signed manifest before it downloads.**
   `latest*.yml` lives in the same release as the binaries it vouches for, and
   Linux builds (and Windows builds until Authenticode signing is switched on)
   aren't OS-signed, so the app also fetches
   `update-manifest.json` + `.sig` from the release and refuses the update unless
   every file it would download matches a hash signed by `UPDATE_SIGNING_KEY`
   (`electron/services/update-manifest.ts`). A release without them is refused
   by every copy that has this check — which is why the publish job won't create
   one.

5. **Once Windows signing is on, every later Windows release must be signed by
   the same publisher.** The first signed release writes `publisherNames` from
   `windows-signing.json` (the certificate's CN) into each install's
   `app-update.yml` as `publisherName`, and electron-updater then refuses any
   update that `Get-AuthenticodeSignature` does not report as Valid and signed
   by one of those names. An unsigned Windows release after that point
   would strand every user. The pipeline enforces both directions. A signed
   build: the signing hook refuses to sign unless electron-builder was handed
   exactly `publisherNames`, and the "Verify Windows Authenticode signatures"
   step (`scripts/verify-win-signatures.mjs`) checks that `app-update.yml`
   pins exactly that list. An unsigned build: the hook does nothing at all
   while signing is disabled, so it is the verify step that fails the build
   if `app-update.yml` carries any `publisherName` (even an empty list). Once
   `publisherNames` is set, a missing certificate chain fails the release
   instead of producing an unsigned one. And because a revert of the
   switch-on empties `publisherNames` too, the release also asks GitHub what
   the release marked Latest pins: if it pins any name, this release must be
   signed under one of them, checked in the Windows job and again just before
   `gh release create`. See
   [WINDOWS_SIGNING.md](./WINDOWS_SIGNING.md) before changing the certificate's
   subject.

### What each platform gets

| Artifact | Auto-updates |
| --- | --- |
| macOS `.dmg` / `.zip` | Yes — the `.zip` is the update payload; the `.dmg` is only for first install |
| Windows NSIS `.exe` | Yes |
| Linux `.AppImage` | Yes |
| Linux `.deb` / `.rpm` | **No** — owned by the package manager |

The app detects the last case and disables checking entirely rather than trying
an in-place swap on a root-owned install. Unpackaged dev builds are disabled the
same way — there is no `app-update.yml` in a `pnpm dev` tree.

### If a user says updates never arrive

On Windows, first check whether the Latest release skipped Windows (see
"Releasing without Windows"): until a release ships Windows again, its copies
cannot find `latest.yml` and stay where they are.

Check, in this order: the release is published rather than draft; `latest.yml`
(or `latest-mac.yml`/`latest-linux.yml`) is attached to it, and so are
`update-manifest.json` and `update-manifest.json.sig`; the version in that file
is higher than theirs; and their build is not a `.deb`/`.rpm`. A refused
verification logs `[Update] Refused <version>: could not verify it …` with the
reason. The app logs
every check to `app.log` with the `[Update]` prefix, including the reason a check
was refused.

## The download page

`apps/site` is a one-page site on GitHub Pages
(`https://sarv.github.io/Inbox/`) that detects the visitor's OS and CPU and
offers the matching installer. It reads `/releases/latest` from the GitHub API
in the visitor's browser, so it always offers the latest **published** release
and needs no redeploy when you publish one — like auto-update, it cannot see a
draft. `.github/workflows/pages.yml` redeploys it only when `apps/site` changes
(on a push to `main`, or by hand from the Actions tab).

When the latest release has no installer for some desktop (a release without
Windows), the page also reads the ten newest releases and offers that desktop
the newest **older** release that has one, with a note naming that version and
saying the latest does not include that OS yet. If that second request fails,
the page says the latest release has no installer for it and links to the
release, as before.

- **One-time setup:** Settings → Pages → Source: *GitHub Actions*.
- **It matches files by name.** If you change an `artifactName` in
  `apps/desktop/package.json`, check `apps/site/src/release-assets.js` and its
  tests, which use the real v1.2.2 asset list as a fixture.
- **Preview locally:** `pnpm --filter @sarvinbox/site dev`.
- **Styling** is `apps/site/src/theme.css`, generated from sarv_theme: only
  the rules the page uses (`THEME_SELECTORS` in
  `apps/site/scripts/theme-subset.mjs`) and the tokens they reach, so this
  public repository does not carry the whole private design system. After
  using a new sarv_theme class, add its selector there and run
  `pnpm --filter @sarvinbox/site sync-theme`; never edit the file by hand.
  A test fails if the page uses a class the file does not define.

## Rebuilding without a new version

If a build fails for an environmental reason (a runner outage, a notarization
timeout), re-run it against the existing tag instead of burning a version:

**Actions → Release → Run workflow**, with *Use workflow from* switched to
*Tags* → the tag, and enter the same tag. A run started from a branch is
refused by the `release` environment (section 1) and builds nothing.

## Local builds

For a signed DMG from the current tree without touching versions or git:

```bash
./scripts/build-dmg.sh --notarize
```

It builds the same universal DMG the release does — there is no `--arch`, since
the arch is pinned in the config and a CLI flag could not have overridden it.
That is for testing and hand-distribution only. It cannot produce Linux or
Windows artifacts, for the reason at the top of this page.

## Troubleshooting

**`if-no-files-found: error` on the upload step** — electron-builder produced
nothing. Read the packaging step's log; on Linux it is usually a missing
`fpm`/`rpm` toolchain, on macOS a certificate that failed to import.

**"FAIL: signed app carries no entitlements"** — the build signed with
`hardenedRuntime` but lost `build/entitlements.mac.plist`. Confirm that file is
still tracked in git: `.gitignore` ignores `apps/desktop/build/*` and only
un-ignores specific files, and this one has been lost to that rule before. A
build without those entitlements crashes V8 on launch.

**Notarization rejected** — almost always an app-specific password that has been
revoked, or an Apple ID that is not on the team named by `APPLE_TEAM_ID`.

**Linux arm64 job cannot find a runner** — the repository is still private; see
the note under "What a release produces".
