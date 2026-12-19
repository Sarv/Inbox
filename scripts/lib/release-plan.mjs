/**
 * Which platforms a release tag builds and publishes.
 *
 * Every platform, unless `.github/release-platforms.json` skips one. Only
 * Windows can be skipped: its build depends on something outside this
 * repository (the code-signing key in a cloud HSM), and when that is out of
 * reach the macOS and Linux builds, which do not need it, should not have to
 * wait. A skipped platform is not built at all, so nothing unsigned can come
 * of it. The publish job refuses the release if a file of a skipped platform
 * reaches it anyway (`check-artifacts`).
 *
 * The file is read from the TAG, so the switch is reviewed and committed like
 * any other change, and a tag cut later from a tree with the switch off builds
 * every platform again. See docs/RELEASING.md, "Releasing without Windows".
 *
 * No dependencies on purpose: the plan job runs it straight after checkout,
 * before anything is installed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where the switch lives, relative to the repository root. */
export const RELEASE_PLATFORMS_IN_REPO = '.github/release-platforms.json';

export const DEFAULT_RELEASE_PLATFORMS_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  RELEASE_PLATFORMS_IN_REPO
);

/**
 * The platforms the switch may skip: the `platform` key of their matrix legs,
 * and the name the log uses.
 */
export const SKIPPABLE_PLATFORMS = Object.freeze({
  windows: Object.freeze({ leg: 'win', name: 'Windows' }),
});

/** A reason is one short line of plain text: it is printed into the run log. */
const MAX_REASON_LENGTH = 300;

/**
 * Every leg the release builds, in the order the workflow lists them. These
 * values ARE the build matrix: release.yml's build job takes them verbatim
 * (`fromJSON(needs.plan.outputs.matrix)`), minus any skipped platform.
 */
export const RELEASE_MATRIX = Object.freeze([
  Object.freeze({
    name: 'macOS',
    id: 'mac',
    os: 'macos-latest',
    platform: 'mac',
    // Both macOS arches build on one runner: Xcode ships both SDKs, so
    // the native addons cross-compile between arm64 and x64 fine. This
    // is the ONLY cross-arch case that works.
    //
    // Two different shapes, on purpose (build.mac.target):
    //  - the DMG is UNIVERSAL: both packs merged with lipo into one fat
    //    binary, so a first-time download never asks which Mac you own;
    //  - the auto-update ZIPs are PER ARCH (arm64, x64). electron-
    //    updater only fetches the blocks that changed (.blockmap), and
    //    in a universal binary the arm64 code signature sits mid-file,
    //    so every release re-shipped the whole x64 half of the 168 MB
    //    Electron Framework: 97 MB of a 258 MB zip for 1.3.2 -> 1.3.3,
    //    against 12 MB on Windows. Per-arch, the signature is at the
    //    end. It also fixes Intel Macs: electron-updater treats any
    //    file with "arm64" in its name as Apple Silicon, so the
    //    universal "...-mac-arm64-amd64.zip" was filtered out for them
    //    and they had NO update to download.
    // The merge is strict -- it refuses to reconcile files that differ
    // between the two packs -- which is why build.files excludes the
    // node-gyp intermediates (obj/, .deps/) whose contents are
    // arch-specific. No arch flag here: every target pins its own.
    args: '--mac',
    // The binary inside the .app bundle, launched directly: `open`
    // returns before the app has done anything. The universal app (the
    // DMG) and the arm64 app (what auto-update ships to Apple Silicon)
    // both run on this runner; the x64 zip is covered by the arch check.
    smoke:
      'apps/desktop/release/mac-universal/Sarv Inbox.app/Contents/MacOS/Sarv Inbox|apps/desktop/release/mac-arm64/Sarv Inbox.app/Contents/MacOS/Sarv Inbox',
    fuses:
      'apps/desktop/release/mac-universal/Sarv Inbox.app|apps/desktop/release/mac-arm64/Sarv Inbox.app|apps/desktop/release/mac/Sarv Inbox.app',
  }),
  // Each Linux arch gets its OWN runner: unlike Xcode and MSVC, the
  // stock gcc on a GitHub runner has no cross toolchain, so the arm64
  // machine cannot compile x64 (`cc: unrecognized command-line option
  // '-m64'`) and vice versa. The --x64/--arm64 flag below is therefore
  // load-bearing, which is why build.linux.target pins no arch of its
  // own -- electron-builder prefers a config arch over the CLI one and
  // would make every runner try to build both.
  //
  // The runner image is ALSO load-bearing, and must stay PINNED to the
  // oldest distro we support -- never `ubuntu-latest`. glibc is
  // backward compatible and never forward: a native addon linked on a
  // newer glibc binds the newest versioned symbols it can see, and then
  // refuses to load anywhere older. `ubuntu-latest` floats forward on
  // its own schedule, so it silently raised that floor to Ubuntu 24.04
  // (glibc 2.39) and 1.2.2 shipped a Linux build that died on launch
  // for every user on Ubuntu 22.04 LTS, Debian 12 or RHEL 9:
  //   libm.so.6: version `GLIBC_2.38' not found (required by
  //   .../better_sqlite3.node)
  // 22.04 (glibc 2.35) resolves on every newer distro too, so building
  // there covers 22.04 through 25.x from one artifact.
  Object.freeze({
    name: 'Linux x64',
    id: 'linux-x64',
    os: 'ubuntu-22.04',
    platform: 'linux',
    args: '--linux --x64',
    unpacked: 'apps/desktop/release/linux-unpacked',
    fuses: 'apps/desktop/release/linux-unpacked/sarv-inbox',
  }),
  Object.freeze({
    name: 'Linux arm64',
    id: 'linux-arm64',
    os: 'ubuntu-22.04-arm',
    platform: 'linux',
    args: '--linux --arm64',
    unpacked: 'apps/desktop/release/linux-arm64-unpacked',
    fuses: 'apps/desktop/release/linux-arm64-unpacked/sarv-inbox',
  }),
  Object.freeze({
    name: 'Windows (x64 + arm64)',
    id: 'win-x64-arm64',
    os: 'windows-latest',
    platform: 'win',
    // Both arches in ONE invocation on purpose: NSIS then emits a
    // SINGLE installer carrying both payloads, which is what we want
    // users to download. Splitting them across runners would produce
    // two installers. The arm64 native addon is cross-compiled here --
    // windows-latest ships the MSVC ARM64 toolset
    // (Microsoft.VisualStudio.Component.VC.Tools.ARM64) -- and the
    // "Verify Windows native addon architecture" step proves the
    // cross-compile actually happened.
    args: '--win --x64 --arm64',
    // x64 only: an x64 runner cannot execute the arm64 build, whose
    // addon CPU is verified from its PE header instead.
    smoke: 'apps/desktop/release/win-unpacked/Sarv Inbox.exe',
    // '|'-separated: both arches come out of this one job.
    fuses:
      'apps/desktop/release/win-unpacked/Sarv Inbox.exe|apps/desktop/release/win-arm64-unpacked/Sarv Inbox.exe',
  }),
]);

/**
 * What a Windows build leaves in the release: the NSIS installer, its
 * blockmap and the Windows update feed (`latest.yml`; macOS and Linux write
 * latest-mac.yml and latest-linux*.yml). The other Windows package formats
 * are listed too, so turning one on later cannot slip past the check.
 */
const WINDOWS_ARTIFACT = /\.(?:exe|msi|msix|appx)(?:\.blockmap)?$/i;
const WINDOWS_FEED = 'latest.yml';

/**
 * @param {string} name A file name in the release.
 * @returns {boolean}
 */
export function isWindowsArtifact(name) {
  return name === WINDOWS_FEED || WINDOWS_ARTIFACT.test(name);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Everything wrong with a release-platforms.json, or [] when it is valid.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function releasePlatformsProblems(raw) {
  if (!isPlainObject(raw)) return ['the file must hold a JSON object'];
  /** @type {string[]} */
  const problems = [];
  for (const key of Object.keys(raw)) {
    if (key !== 'skip') problems.push(`unknown key "${key}" (only "skip" is allowed)`);
  }
  if (!('skip' in raw)) {
    problems.push('"skip" is missing: write "skip": {} to build every platform');
    return problems;
  }
  const { skip } = raw;
  if (!isPlainObject(skip)) {
    problems.push('"skip" must be an object of platform: reason');
    return problems;
  }
  for (const [platform, reason] of Object.entries(skip)) {
    if (!Object.hasOwn(SKIPPABLE_PLATFORMS, platform)) {
      problems.push(
        `skip.${platform}: only ${Object.keys(SKIPPABLE_PLATFORMS).join(', ')} can be skipped`
      );
      continue;
    }
    if (typeof reason !== 'string' || reason.trim() === '') {
      problems.push(`skip.${platform}: give the reason as a non-empty string`);
    } else if (reason.length > MAX_REASON_LENGTH) {
      problems.push(`skip.${platform}: the reason must be at most ${MAX_REASON_LENGTH} characters`);
    } else if (/\p{Cc}/u.test(reason) || reason.includes('::')) {
      problems.push(
        `skip.${platform}: the reason must be one line of plain text (no control characters or "::")`
      );
    }
  }
  return problems;
}

/**
 * @typedef {{ skip: Partial<Record<keyof typeof SKIPPABLE_PLATFORMS, string>> }} ReleasePlatforms
 */

/**
 * Read and validate the switch. A missing, unreadable or invalid file
 * THROWS: the release stops rather than guessing which platforms to build.
 *
 * @param {string} [file]
 * @returns {ReleasePlatforms}
 */
export function loadReleasePlatforms(file = DEFAULT_RELEASE_PLATFORMS_PATH) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(
      `cannot read ${RELEASE_PLATFORMS_IN_REPO}: ${/** @type {Error} */ (error).message}`
    );
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${RELEASE_PLATFORMS_IN_REPO} is not JSON: ${/** @type {Error} */ (error).message}`
    );
  }
  const problems = releasePlatformsProblems(raw);
  if (problems.length > 0) {
    throw new Error(`${RELEASE_PLATFORMS_IN_REPO} is invalid:\n  - ${problems.join('\n  - ')}`);
  }
  return /** @type {ReleasePlatforms} */ (raw);
}

/**
 * The build matrix and what was left out.
 *
 * @param {ReleasePlatforms} platforms
 * @returns {{
 *   matrix: { include: Array<Record<string, string>> },
 *   windows: boolean,
 *   skipped: Array<{ platform: string, name: string, reason: string }>,
 * }}
 */
export function releasePlan(platforms) {
  const skipped = Object.entries(platforms.skip).map(([platform, reason]) => ({
    platform,
    name: SKIPPABLE_PLATFORMS[/** @type {keyof typeof SKIPPABLE_PLATFORMS} */ (platform)].name,
    reason: /** @type {string} */ (reason),
  }));
  const skippedLegs = new Set(
    skipped.map(
      ({ platform }) =>
        SKIPPABLE_PLATFORMS[/** @type {keyof typeof SKIPPABLE_PLATFORMS} */ (platform)].leg
    )
  );
  return {
    matrix: {
      include: RELEASE_MATRIX.filter((leg) => !skippedLegs.has(leg.platform)).map((leg) => ({
        ...leg,
      })),
    },
    windows: !skippedLegs.has(SKIPPABLE_PLATFORMS.windows.leg),
    skipped,
  };
}

/**
 * @param {Record<string, string>} outputs
 * @returns {string}
 */
function formatGithubOutput(outputs) {
  return Object.entries(outputs)
    .map(([key, value]) => {
      if (/[\r\n]/.test(value)) throw new Error(`output ${key} contains a line break`);
      return `${key}=${value}\n`;
    })
    .join('');
}

const USAGE = 'usage: node scripts/release-plan.mjs plan [--github-output] | check-artifacts <dir>';

/**
 * @typedef {{
 *   env?: Record<string, string | undefined>,
 *   log?: (message: string) => void,
 *   error?: (message: string) => void,
 *   configPath?: string,
 * }} PlanIo
 */

/**
 * `plan [--github-output]`: log what this tag builds and, for the workflow,
 * write `matrix` (one JSON line) and `windows` (true/false).
 *
 * `check-artifacts <dir>`: for a release without Windows, exit 1 if any
 * Windows file is in <dir> (the downloaded release artifacts). Also exit 1 if
 * the switch builds Windows after all: the workflow runs this INSTEAD of the
 * signature check, so a disagreement must stop the release, not pass it.
 *
 * @param {string[]} argv
 * @param {PlanIo} [io]
 * @returns {number} Exit code.
 */
export function releasePlanCli(argv, io = {}) {
  const {
    env = process.env,
    log = console.log,
    error = console.error,
    configPath = DEFAULT_RELEASE_PLATFORMS_PATH,
  } = io;
  const [command, ...rest] = argv;
  try {
    if (command === 'plan') {
      const plan = releasePlan(loadReleasePlatforms(configPath));
      log(`Building: ${plan.matrix.include.map((leg) => leg.name).join(', ')}.`);
      for (const { name, reason } of plan.skipped) {
        log(
          `::warning::${name} is not built in this release (${RELEASE_PLATFORMS_IN_REPO}): ${reason}`
        );
      }
      if (rest.includes('--github-output')) {
        if (!env.GITHUB_OUTPUT)
          throw new Error('--github-output given but GITHUB_OUTPUT is not set');
        fs.appendFileSync(
          env.GITHUB_OUTPUT,
          formatGithubOutput({
            matrix: JSON.stringify(plan.matrix),
            windows: String(plan.windows),
          })
        );
      }
      return 0;
    }
    if (command === 'check-artifacts') {
      const [dir] = rest;
      if (!dir) {
        error(USAGE);
        return 2;
      }
      const plan = releasePlan(loadReleasePlatforms(configPath));
      if (plan.windows) {
        // The workflow calls this only when the plan job said Windows is
        // skipped. A tree that disagrees must not pass for "nothing to check":
        // in this mode the signature check does not run.
        error(
          `::error::check-artifacts is for a release without Windows, but ${RELEASE_PLATFORMS_IN_REPO} builds Windows in this one.`
        );
        return 1;
      }
      const names = fs.readdirSync(dir);
      const windowsFiles = names.filter(isWindowsArtifact);
      if (windowsFiles.length > 0) {
        error(
          `::error::Windows is skipped in this release (${RELEASE_PLATFORMS_IN_REPO}), but Windows files reached it: ${windowsFiles.join(', ')}. Refusing to publish.`
        );
        return 1;
      }
      log(`OK: no Windows files among the ${names.length} release files (Windows is skipped).`);
      return 0;
    }
    error(USAGE);
    return 2;
  } catch (caught) {
    error(`::error::${/** @type {Error} */ (caught).message}`);
    return 1;
  }
}
