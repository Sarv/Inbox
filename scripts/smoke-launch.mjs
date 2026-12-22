#!/usr/bin/env node
/*
 * Start a packaged build and fail the release if it cannot start.
 *
 * Run by .github/workflows/release.yml on each platform's own runner, after
 * electron-builder packs the app. See scripts/lib/smoke-run.mjs for why:
 * every check before this one read the artifact, and reading a binary cannot
 * tell you it runs. v1.2.2 was signed, verified, uploaded and dead on launch.
 *
 * The app cooperates: SARV_SMOKE_TEST=1 makes it boot, prove the native SQLite
 * module loads, print a marker naming the Electron it runs, and exit 0 without
 * touching a database (see apps/desktop/electron/services/smoke-test.ts). That
 * Electron must be the exact version apps/desktop/package.json pins.
 *
 * It is then launched once more for each switch in REFUSED_LAUNCHES
 * (`--remote-debugging-port=0`, CASA 6.2.1; `--ignore-certificate-errors`,
 * CASA 4.1.2), which a release must refuse (exit 78, release-debug-boot.ts):
 * a build that starts with a debugger port open, or with certificate checks
 * off, fails the release here.
 *
 * Usage:
 *   node scripts/smoke-launch.mjs <path-to-app-binary> [--timeout=120]
 *
 * Examples:
 *   node scripts/smoke-launch.mjs apps/desktop/release/linux-unpacked/sarv-inbox
 *   node scripts/smoke-launch.mjs "apps/desktop/release/win-unpacked/Sarv Inbox.exe"
 *
 * Linux needs a display even to reach app.whenReady, so the workflow runs this
 * under xvfb-run.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  REFUSED_LAUNCHES,
  SMOKE_TEST_OK_MARKER,
  evaluateRefusalRun,
  evaluateSmokeRun,
  expectedElectronVersion,
  refusalLaunchArgs,
  smokeLaunchArgs,
} from './lib/smoke-run.mjs';

/** Long enough for a cold first start on a loaded runner, short enough to fail a hang. */
const DEFAULT_TIMEOUT_MS = 120_000;

/** Tail of the app's own output shown on failure, in characters. */
const OUTPUT_TAIL = 4000;

/**
 * @param {string[]} args
 * @returns {{ binary: string | null, timeoutMs: number }}
 */
function parseArgs(args) {
  /** @type {string | null} */
  let binary = null;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  for (const arg of args) {
    const flag = /^--timeout=(\d+)$/.exec(arg);
    if (flag) timeoutMs = Number(flag[1]) * 1000;
    else if (binary === null) binary = arg;
  }
  return { binary, timeoutMs };
}

/**
 * What the app wrote to its marker file, or null when it wrote none.
 *
 * @param {string} file
 * @returns {string | null}
 */
function readMarker(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * @param {string} binary
 * @param {number} timeoutMs
 * @returns {Promise<number>} Process exit code.
 */
async function run(binary, timeoutMs) {
  if (!existsSync(binary)) {
    console.error(`FAIL: no packaged app at ${binary} — nothing was started.`);
    return 1;
  }

  let expectedElectron;
  try {
    expectedElectron = expectedElectronVersion(
      JSON.parse(readFileSync(new URL('../apps/desktop/package.json', import.meta.url), 'utf8')),
    );
  } catch (error) {
    console.error(`FAIL: ${error.message}`);
    return 1;
  }

  // A private userData dir keeps the run from adopting (or leaving behind) any
  // state on the runner, so a second smoke run is identical to the first.
  const scratch = mkdtempSync(join(tmpdir(), 'sarv-smoke-'));

  try {
    const outcome = await launch(binary, smokeLaunchArgs(process.platform), join(scratch, 'ok'), timeoutMs);
    const { ok, reason } = evaluateSmokeRun({ ...outcome, expectedElectron });
    if (!ok) {
      reportFailure(binary, reason, outcome.output);
      console.error('Do not publish this build: it fails the same way on a user machine, and');
      console.error('an app that cannot open its database looks like one with no mail.');
      return 1;
    }
    console.log(`OK: ${reason} (${SMOKE_TEST_OK_MARKER})`);

    // CASA 6.2.1 and 4.1.2: the packaged release must refuse to start with a
    // debugging switch, and with a switch that turns certificate checks off
    // (apps/desktop/electron/release-debug-boot.ts). Proven here, on each
    // platform's own build, rather than assumed from a unit test.
    for (const [index, refusedLaunch] of REFUSED_LAUNCHES.entries()) {
      const refusal = await launch(binary, refusalLaunchArgs(process.platform, refusedLaunch), join(scratch, `refusal-${index}`), timeoutMs);
      const refused = evaluateRefusalRun(refusal, refusedLaunch);
      if (!refused.ok) {
        reportFailure(binary, refused.reason, refusal.output);
        console.error(`Do not publish this build: a release that accepts ${refusedLaunch.name}`);
        console.error(`${refusedLaunch.risk}.`);
        return 1;
      }
      console.log(`OK: ${refused.reason}`);
    }
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Start the packaged app once in smoke-test mode and wait for it to end.
 *
 * @param {string} binary
 * @param {string[]} args
 * @param {string} markerFile Where the app records success; fresh per launch.
 * @param {number} timeoutMs
 * @returns {Promise<{ code: number | null, signal: string | null, timedOut: boolean, output: string, markerText: string | null, timeoutMs: number }>}
 */
function launch(binary, args, markerFile, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      env: {
        ...process.env,
        SARV_SMOKE_TEST: '1',
        SARV_SMOKE_TEST_FILE: markerFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    /** @param {Buffer} chunk */
    const collect = (chunk) => {
      output += chunk.toString();
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, signal: 'SIGKILL', timedOut: true, output, markerText: readMarker(markerFile), timeoutMs });
    }, timeoutMs);
    timer.unref?.();

    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: 1, signal: null, timedOut: false, output: `${output}\n${error.message}`, markerText: null, timeoutMs });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut: false, output, markerText: readMarker(markerFile), timeoutMs });
    });
  });
}

/**
 * @param {string} binary
 * @param {string} reason
 * @param {string} output
 */
function reportFailure(binary, reason, output) {
  console.error(`FAIL: ${binary}`);
  console.error(`      ${reason}`);
  console.error('');
  console.error('--- app output (tail) ---');
  console.error(output.slice(-OUTPUT_TAIL) || '(the app printed nothing at all)');
  console.error('--- end ---');
  console.error('');
}

const { binary, timeoutMs } = parseArgs(process.argv.slice(2));
if (binary === null) {
  console.error('usage: node scripts/smoke-launch.mjs <path-to-app-binary> [--timeout=120]');
  process.exit(2);
}
process.exit(await run(binary, timeoutMs));
