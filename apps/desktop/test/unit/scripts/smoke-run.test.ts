import { describe, expect, it } from 'vitest';

import {
  REFUSED_LAUNCHES,
  RELEASE_DEBUG_REFUSED_EXIT_CODE,
  SMOKE_TEST_OK_MARKER,
  evaluateRefusalRun,
  evaluateSmokeRun,
  expectedElectronVersion,
  refusalLaunchArgs,
  reportedElectronVersion,
  smokeLaunchArgs,
} from '../../../../../scripts/lib/smoke-run.mjs';
import { SMOKE_TEST_OK_MARKER as APP_MARKER, smokeTestReport } from '../../../electron/services/smoke-test';
import {
  RELEASE_DEBUG_REFUSED_EXIT_CODE as APP_REFUSED_CODE,
  RELEASE_REFUSED_SECURITY_SWITCHES,
  RELEASE_REFUSED_SWITCHES,
} from '../../../electron/utils/release-debug-guard';
import desktopPackageJson from '../../../package.json';

/**
 * Guards the release step that starts each packaged build before anyone else
 * does.
 *
 * Every other check reads the artifact -- signature, CPU of each addon,
 * whether node_modules were packed -- and v1.2.2 passed all of them while
 * being unable to launch at all on Ubuntu 22.04. Reading a binary cannot tell
 * you it runs. The value of this check is entirely in what it REFUSES to pass,
 * so those cases are what is tested.
 */

/**
 * A run that should pass, which each case below breaks in exactly one way.
 * Changed deliberately (CASA I-4): the app now reports the Electron it runs
 * (`electron=…`, in its output and its marker file) and the launcher compares
 * it with the pinned version, so the run carries `markerText` (the file's
 * content, null when absent) instead of `markerFileFound`, plus
 * `expectedElectron`.
 */
const healthyRun = {
  code: 0,
  signal: null,
  timedOut: false,
  output: `[Main] ${SMOKE_TEST_OK_MARKER} electron=44.5.1 — packaged app booted`,
  markerText: `${SMOKE_TEST_OK_MARKER} electron=44.5.1\n`,
  timeoutMs: 120_000,
  expectedElectron: '44.5.1',
};

describe('evaluateSmokeRun', () => {
  it('passes a run that started and reported readiness', () => {
    expect(evaluateSmokeRun(healthyRun)).toEqual({ ok: true, reason: expect.stringContaining('started') });
  });

  // A hang is the shape of a build that stopped at a dialog: on a runner there
  // is nobody to click OK, so it would otherwise wait forever and look busy.
  it('fails a run that never finished', () => {
    const result = evaluateSmokeRun({ ...healthyRun, timedOut: true, code: null, signal: 'SIGKILL', markerText: null });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('120s');
  });

  it('fails a run that exited non-zero, naming the code or the signal', () => {
    expect(evaluateSmokeRun({ ...healthyRun, code: 1, markerText: null }).reason).toContain('code 1');
    expect(evaluateSmokeRun({ ...healthyRun, code: null, signal: 'SIGSEGV', markerText: null }).reason).toContain('SIGSEGV');
  });

  // The case that makes this check worth having. An app whose whenReady handler
  // returns early -- a failed native-module guard, a lost single-instance lock --
  // exits perfectly cleanly having done nothing at all.
  it('fails a clean exit that never reported readiness', () => {
    const result = evaluateSmokeRun({ ...healthyRun, output: 'starting…', markerText: null });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain(SMOKE_TEST_OK_MARKER);
  });

  // Windows GUI binaries do not always hand a parent usable stdout, so the
  // marker file alone has to be enough to pass.
  it('accepts the marker file when the app printed nothing', () => {
    expect(evaluateSmokeRun({ ...healthyRun, output: '' }).ok).toBe(true);
  });

  // The other way round: the marker file is best-effort, and stdout alone
  // carries the same report.
  it('accepts the printed report when the app wrote no marker file', () => {
    expect(evaluateSmokeRun({ ...healthyRun, markerText: null }).ok).toBe(true);
  });

  // THE CASA I-4 case: a stale `build.electronVersion` packaged Electron 43.2.0
  // for eight releases while every test ran on 44. Breaks: a build carrying a
  // different runtime from the pinned one is published.
  it('fails a build that runs a different Electron from the pinned one, naming both', () => {
    const stale = `${SMOKE_TEST_OK_MARKER} electron=43.2.0`;
    const result = evaluateSmokeRun({ ...healthyRun, output: stale, markerText: stale });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('43.2.0');
    expect(result.reason).toContain('44.5.1');
  });

  // Breaks: an app that stops reporting its runtime passes without the check
  // ever having run.
  it('fails a run that reported readiness but no Electron version', () => {
    const result = evaluateSmokeRun({ ...healthyRun, output: SMOKE_TEST_OK_MARKER, markerText: `${SMOKE_TEST_OK_MARKER}\n` });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('never reported which Electron');
    expect(result.reason).toContain('44.5.1');
  });
});

describe('reportedElectronVersion', () => {
  // Breaks: an unrelated line mentioning electron= (a dependency's log, say)
  // stands in for the app's own report.
  it('reads only the version right after the marker', () => {
    expect(reportedElectronVersion(`x electron=1.0.0\n[Main] ${SMOKE_TEST_OK_MARKER} electron=44.5.1 — booted`)).toBe('44.5.1');
    expect(reportedElectronVersion('electron=44.5.1')).toBeNull();
    expect(reportedElectronVersion(`${SMOKE_TEST_OK_MARKER} electron=`)).toBeNull();
    expect(reportedElectronVersion('')).toBeNull();
  });
});

describe('expectedElectronVersion', () => {
  // Breaks: a range slips through, and the smoke launch compares the packaged
  // runtime with something that is not a version.
  it('accepts only an exact version', () => {
    expect(expectedElectronVersion({ devDependencies: { electron: '44.5.1' } })).toBe('44.5.1');
    expect(expectedElectronVersion({ devDependencies: { electron: '45.0.0-beta.3' } })).toBe('45.0.0-beta.3');
    for (const spec of ['^44.5.1', '~44.5.1', '>=44', '44', 'latest', '']) {
      expect(() => expectedElectronVersion({ devDependencies: { electron: spec } })).toThrow(/exact version/);
    }
    expect(() => expectedElectronVersion({})).toThrow(/exact version/);
  });

  // Breaks: the launcher reads a version the repo no longer pins (the real
  // package.json is what release.yml's smoke launch reads).
  it('reads the real desktop package.json', () => {
    expect(expectedElectronVersion(desktopPackageJson)).toBe(desktopPackageJson.devDependencies.electron);
  });
});

describe('smokeLaunchArgs', () => {
  // Without --no-sandbox the unpacked Linux tree aborts before any of our code
  // runs (chrome-sandbox is only setuid once the .deb installs it), which would
  // report a perfectly good build as broken.
  it('disables the sandbox on Linux only', () => {
    expect(smokeLaunchArgs('linux')).toEqual(['--smoke-test', '--no-sandbox']);
    expect(smokeLaunchArgs('darwin')).toEqual(['--smoke-test']);
    expect(smokeLaunchArgs('win32')).toEqual(['--smoke-test']);
  });
});

// The marker is written twice -- once in the app, once in the launcher -- and
// nothing at runtime notices when they drift. A check that can never match is a
// check that is not running, so the two are pinned together here.
describe('the marker the app prints and the one the launcher looks for', () => {
  it('are the same string', () => {
    expect(SMOKE_TEST_OK_MARKER).toBe(APP_MARKER);
  });

  // Breaks: the app's report and the launcher's parser drift apart, and every
  // release fails (or, with a looser parser, passes without checking).
  it('carry the Electron version in a form the launcher reads back', () => {
    expect(reportedElectronVersion(`[Main] ${smokeTestReport('44.5.1')} — booted`)).toBe('44.5.1');
  });
});

// CASA 6.2.1 and 4.1.2: the refusal launches prove each packaged release
// refuses to start with a debugger port and with certificate checks off. What
// breaks if these go red: a release whose guard is not running (or crashes
// instead of refusing) is published.
// Changed deliberately (1.5.4): one launch with --remote-debugging-port
// became one launch per REFUSED_LAUNCHES entry, so debugRefusalLaunchArgs /
// evaluateDebugRefusalRun became refusalLaunchArgs / evaluateRefusalRun, which
// take the launch they are about. Every assertion below is kept.
describe('the refusal launches', () => {
  const [debugLaunch, certificateLaunch] = REFUSED_LAUNCHES;
  const refusedRun = {
    code: RELEASE_DEBUG_REFUSED_EXIT_CODE,
    signal: null,
    timedOut: false,
    output: '[ERROR] [release-guard] Refusing to start: … (--remote-debugging-port).',
    markerText: null,
    timeoutMs: 120_000,
  };

  it('passes a release that exited with the refusal code', () => {
    expect(evaluateRefusalRun(refusedRun, debugLaunch)).toEqual({ ok: true, reason: expect.stringContaining('refused') });
  });

  // THE case: the guard did not run, the app started with the port open and
  // only the smoke gate stopped it.
  it('fails a release that started anyway', () => {
    const result = evaluateRefusalRun({ ...refusedRun, code: 0, markerText: `${SMOKE_TEST_OK_MARKER} electron=44.5.1` }, debugLaunch);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('STARTED');
  });

  // THE 1.5.4 case: a release that started with --ignore-certificate-errors
  // (it accepts any certificate) is published because the workflow only
  // ever tried the debugging switch. Breaks too: the failure names the wrong
  // switch, and whoever reads the release log looks in the wrong place.
  it('fails a release that started with certificate checks off, naming that switch', () => {
    const started = evaluateRefusalRun({ ...refusedRun, code: 0, output: '' }, certificateLaunch);
    expect(started.ok).toBe(false);
    expect(started.reason).toContain('STARTED with --ignore-certificate-errors');
    expect(started.reason).toContain('accepts any certificate');
    expect(started.reason).not.toContain('--remote-debugging-port');
    const refused = evaluateRefusalRun(refusedRun, certificateLaunch);
    expect(refused).toEqual({ ok: true, reason: 'the packaged app refused to start with --ignore-certificate-errors (exit 78).' });
    expect(evaluateRefusalRun({ ...refusedRun, code: null, signal: 'SIGKILL', timedOut: true }, certificateLaunch).reason)
      .toContain('launched with --ignore-certificate-errors did not exit within 120s');
  });

  // Breaks: a crash on launch (any other code, or a signal) is taken as a
  // refusal and proves nothing about the guard.
  it('fails a crash, a signal or a hang, naming what happened', () => {
    expect(evaluateRefusalRun({ ...refusedRun, code: 1 }, debugLaunch)).toEqual({ ok: false, reason: expect.stringContaining('with code 1') });
    expect(evaluateRefusalRun({ ...refusedRun, code: null, signal: 'SIGSEGV' }, debugLaunch)).toEqual({ ok: false, reason: expect.stringContaining('SIGSEGV') });
    expect(evaluateRefusalRun({ ...refusedRun, code: null, signal: 'SIGKILL', timedOut: true }, debugLaunch).ok).toBe(false);
  });

  // Breaks: a non-zero exit that still printed the smoke marker (the app ran
  // past the guard) passes.
  it('fails a run that reached the smoke gate whatever its exit code', () => {
    for (const launch of REFUSED_LAUNCHES) {
      expect(evaluateRefusalRun({ ...refusedRun, code: 3, output: `${SMOKE_TEST_OK_MARKER} electron=44.5.1` }, launch).ok).toBe(false);
    }
  });

  // Breaks: the launch stops passing the switch the guard refuses, or drops
  // the smoke arguments (Linux then aborts in the sandbox for another reason).
  it('adds a refused debugging switch to the smoke arguments', () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
      expect(refusalLaunchArgs(platform, debugLaunch)).toEqual([...smokeLaunchArgs(platform), '--remote-debugging-port=0']);
    }
    expect(Object.keys(RELEASE_REFUSED_SWITCHES)).toContain('remote-debugging-port');
  });

  // Breaks: the release stops proving a certificate switch is refused (the
  // CASA 4.1.2 evidence), or tries one the app does not refuse, so every
  // release fails — or one it refuses under another list's wording.
  it('launches once with the debugging switch and once with a certificate switch the app refuses', () => {
    expect(REFUSED_LAUNCHES.map((launch) => launch.name)).toEqual(['--remote-debugging-port', '--ignore-certificate-errors']);
    for (const platform of ['linux', 'darwin', 'win32']) {
      expect(refusalLaunchArgs(platform, certificateLaunch)).toEqual([...smokeLaunchArgs(platform), '--ignore-certificate-errors']);
    }
    expect(Object.keys(RELEASE_REFUSED_SECURITY_SWITCHES)).toContain('ignore-certificate-errors');
    // Each launch's argument is the switch it names (a value at most), so the
    // name in the failure message is the switch that was really passed.
    for (const launch of REFUSED_LAUNCHES) expect(launch.arg.split('=')[0]).toBe(launch.name);
  });

  // Written twice, like the marker: the app's exit code and the launcher's.
  it('expects exactly the code the app exits with', () => {
    expect(RELEASE_DEBUG_REFUSED_EXIT_CODE).toBe(APP_REFUSED_CODE);
  });
});
