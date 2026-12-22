import { describe, expect, it } from 'vitest';

import { EXPECTED_FUSES } from '../../../../../../scripts/lib/electron-fuses.mjs';
import {
  isClearedInRelease,
  isRefusedSecuritySwitch,
  logLevelHint,
  planReleaseDebugGuard,
  RELAUNCHED_WITHOUT_ENV_SWITCH,
  relaunchMessage,
  relaunchOptions,
  relaunchVariableSet,
  RELEASE_CLEARED_ENV,
  RELEASE_RELAUNCH_ENV,
  RELEASE_REFUSED_SECURITY_SWITCHES,
  RELEASE_REFUSED_SWITCHES,
  REFUSAL_DIALOG_TITLE,
  refusalDialog,
  refusalDialogAllowed,
  refusalMessage,
  releaseLogLevel,
} from '../../../../electron/utils/release-debug-guard';
import desktopPackageJson from '../../../../package.json';

/**
 * A release build's debug modes (CASA 6.2.1), decided without touching the
 * process. release-debug-boot.test.ts covers applying the plan.
 *
 * What breaks if this goes red: either a shipped app can again be started with
 * a debugger attached, Chromium's or Node's debug output on, certificate or
 * same-origin checks off (CASA 4.1.2), or the log level raised to debug — or
 * the dev workflow (`INBOX_DEBUG_PORT`, `SARV_LOG_LEVEL`,
 * the `SARV_DEBUG_*` switches) stops working.
 */

/** A launch that carried exactly these switches. */
function switches(...names: string[]): (name: string) => boolean {
  return (name) => names.includes(name);
}

const EVERY_SWITCH = Object.keys(RELEASE_REFUSED_SWITCHES);
const EVERY_SECURITY_SWITCH = Object.keys(RELEASE_REFUSED_SECURITY_SWITCHES);
const EVERY_RELAUNCH_ENV = Object.fromEntries(Object.keys(RELEASE_RELAUNCH_ENV).map((name) => [name, '1']));

/** A release launch: a first launch may restart itself once, a restart (or the smoke launch) may not. */
function release(hasSwitch: (name: string) => boolean, env: Record<string, string | undefined>, mayRelaunch = true) {
  return planReleaseDebugGuard({ releaseBundle: true, hasSwitch, env, mayRelaunch });
}

describe('planReleaseDebugGuard: refused switches', () => {
  // THE finding: `open -a "Sarv Inbox" --args --remote-debugging-port=9222`
  // gave anyone a CDP session in the window that holds the preload bridge.
  it('refuses --remote-debugging-port in a release', () => {
    const plan = release(switches('remote-debugging-port'), {});
    expect(plan.refused).toEqual(['--remote-debugging-port']);
  });

  // Breaks: the same session over fds 3/4 (how Puppeteer attaches) stays open.
  it('refuses --remote-debugging-pipe in a release', () => {
    const plan = release(switches('remote-debugging-pipe'), {});
    expect(plan.refused).toEqual(['--remote-debugging-pipe']);
  });

  // Breaks: one of the measured debug outputs (Chromium log, net log, tracing,
  // TLS key log, V8 heap dump) or the Node inspector works in a release again.
  it.each(EVERY_SWITCH)('refuses --%s in a release', (name) => {
    const plan = release(switches(name), {});
    expect(plan.refused).toEqual([`--${name}`]);
  });

  // Breaks: the list loses an entry the measurements showed exposes mail,
  // tokens or keys (see release-debug-guard.ts for each measurement).
  it('covers every switch that was measured to attach or leak', () => {
    expect(EVERY_SWITCH).toEqual(expect.arrayContaining([
      'remote-debugging-port', 'remote-debugging-pipe', 'js-flags', 'enable-logging', 'v', 'vmodule',
      'log-net-log', 'trace-startup', 'trace-config-file', 'enable-tracing', 'ssl-key-log-file', 'inspect', 'inspect-brk',
    ]));
  });

  // Breaks: a normal launch is refused (the CI smoke launch passes
  // --smoke-test and, on Linux, --no-sandbox; neither is a debug switch).
  it('refuses nothing on a plain launch, or one with the smoke-test switches', () => {
    const plan = release(switches('smoke-test', 'no-sandbox', 'log-level'), { PATH: '/usr/bin', SARV_SMOKE_TEST: '1' }, false);
    expect(plan.refused).toEqual([]);
  });

  // Breaks: several switches are reported as one, and the user removes one,
  // relaunches and is refused again.
  // Changed deliberately (1.5.3 review): this used to name NODE_DEBUG in the
  // same refusal. A variable is no longer refused on a first launch (the
  // launch without the switch restarts without it), so naming it would tell
  // the user to remove something they need not.
  it('names every refused switch at once, and only the switches', () => {
    const plan = release(switches('remote-debugging-port', 'enable-logging'), { NODE_DEBUG: 'tls' });
    expect(plan.refused).toEqual(['--remote-debugging-port', '--enable-logging']);
    expect(plan.relaunchWithout).toEqual([]);
  });

  // Breaks: a switch passed to the restart itself (or to a smoke launch) is
  // let through because that launch may not restart.
  it('refuses a switch whether or not the launch may restart', () => {
    expect(release(switches('remote-debugging-port'), {}, false).refused).toEqual(['--remote-debugging-port']);
  });
});

describe('planReleaseDebugGuard: switches that turn a security check off (CASA 4.1.2)', () => {
  // THE 1.5.4 finding: `open -a "Sarv Inbox" --args --ignore-certificate-errors`
  // started a release that accepted any certificate for the app window and
  // every Chromium request main makes (measured on Electron 44.9.3).
  it.each(EVERY_SECURITY_SWITCH)('refuses --%s in a release, whether or not the launch may restart', (name) => {
    expect(release(switches(name), {}).refused).toEqual([`--${name}`]);
    expect(release(switches(name), {}, false).refused).toEqual([`--${name}`]);
  });

  // Breaks: the list loses one of the switches measured to accept an
  // untrusted certificate (or another origin's response) in a window or in
  // Chromium's requests.
  it('covers every switch measured to skip a certificate or same-origin check', () => {
    expect(EVERY_SECURITY_SWITCH).toEqual(expect.arrayContaining([
      'ignore-certificate-errors', 'ignore-certificate-errors-spki-list', 'allow-insecure-localhost', 'disable-web-security',
    ]));
  });

  // Breaks: a security switch and a debugging switch are reported apart, and
  // the user removes one, relaunches and is refused again.
  it('names a security switch together with a debugging switch, in one refusal', () => {
    const plan = release(switches('remote-debugging-port', 'ignore-certificate-errors-spki-list'), {});
    expect(plan.refused).toEqual(['--remote-debugging-port', '--ignore-certificate-errors-spki-list']);
  });

  // Breaks: a refusal that names a security switch is worded as a debugging
  // one, or the reverse (what the box and the log line say keys on this).
  it('tells a security switch from a debugging switch and from a variable', () => {
    for (const name of EVERY_SECURITY_SWITCH) expect(isRefusedSecuritySwitch(`--${name}`)).toBe(true);
    expect(isRefusedSecuritySwitch('--remote-debugging-port')).toBe(false);
    expect(isRefusedSecuritySwitch('ignore-certificate-errors')).toBe(false);
    expect(isRefusedSecuritySwitch('NODE_DEBUG')).toBe(false);
    expect(isRefusedSecuritySwitch('--constructor')).toBe(false);
  });

  // Breaks: one name lands in both lists and the wording of its refusal
  // depends on which list is read first.
  it('keeps the two switch lists apart', () => {
    expect(EVERY_SECURITY_SWITCH.filter((name) => EVERY_SWITCH.includes(name))).toEqual([]);
  });

  // Breaks: a dev or CI run that passes no such switch is refused.
  it('refuses nothing for switches that turn no check off', () => {
    const plan = release(switches('ignore-urlfetcher-cert-requests', 'ignore-ssl-errors', 'user-data-dir', 'proxy-server'), {});
    expect(plan.refused).toEqual([]);
  });
});

describe('planReleaseDebugGuard: variables read when the process starts', () => {
  // THE review finding (1.5.3). Breaks: a variable set machine-wide (by a
  // developer, or an administrator's policy) refuses every launch again —
  // the updater's restart and every mailto:/webcal:/.ics hand-off included —
  // instead of restarting once without it.
  it.each(Object.keys(RELEASE_RELAUNCH_ENV))('restarts once without %s instead of refusing', (name) => {
    const plan = release(switches(), { [name]: '1' });
    expect(plan.relaunchWithout).toEqual([name]);
    expect(plan.refused).toEqual([]);
  });

  // Breaks: the restart (the loop guard on its command line) still has one —
  // the environment did not drop it — and restarts forever, or runs with it.
  it.each(Object.keys(RELEASE_RELAUNCH_ENV))('refuses %s in the restart itself', (name) => {
    const plan = release(switches(), { [name]: '1' }, false);
    expect(plan.refused).toEqual([name]);
    expect(plan.relaunchWithout).toEqual([]);
  });

  // Breaks: a variable read before our first line keeps its output on in a
  // release because only some of several were deleted before the restart.
  it('restarts without every one present at once, an empty one included', () => {
    const plan = release(switches(), { SSLKEYLOGFILE: '/tmp/keys', NODE_DEBUG: 'http', ELECTRON_LOG_FILE: '' });
    expect(plan.relaunchWithout).toEqual(['ELECTRON_LOG_FILE', 'SSLKEYLOGFILE', 'NODE_DEBUG']);
  });

  // Breaks: an empty value, which its reader ignores (measured: Node and
  // Chromium), costs a restart — or a refusal in the restart.
  it('treats an empty NODE_DEBUG, NODE_DEBUG_NATIVE, SSLKEYLOGFILE or ELECTRON_LOG_FILE as unset', () => {
    const env = { NODE_DEBUG: '', NODE_DEBUG_NATIVE: '', SSLKEYLOGFILE: '', ELECTRON_LOG_FILE: '' };
    expect(release(switches(), env)).toMatchObject({ refused: [], relaunchWithout: [] });
    expect(release(switches(), env, false)).toMatchObject({ refused: [], relaunchWithout: [] });
  });

  // Breaks: ELECTRON_ENABLE_LOGGING= (empty) turns Chromium's log on —
  // Electron tests whether the variable exists, not what it says (measured:
  // renderer console lines in the log) — and is let through as "unset".
  it('treats an empty ELECTRON_ENABLE_LOGGING as set', () => {
    expect(release(switches(), { ELECTRON_ENABLE_LOGGING: '' }).relaunchWithout).toEqual(['ELECTRON_ENABLE_LOGGING']);
    expect(release(switches(), { ELECTRON_ENABLE_LOGGING: '' }, false).refused).toEqual(['ELECTRON_ENABLE_LOGGING']);
    expect(relaunchVariableSet('ELECTRON_ENABLE_LOGGING', '')).toBe(true);
    expect(relaunchVariableSet('NODE_DEBUG', '')).toBe(false);
    expect(relaunchVariableSet('NODE_DEBUG', undefined)).toBe(false);
    expect(relaunchVariableSet('NODE_DEBUG', 'tls')).toBe(true);
  });

  // Changed deliberately (1.5.4): this said the guard "honours"
  // NODE_EXTRA_CA_CERTS. The guard only leaves it alone; a packaged release
  // never has it, because Electron removes it under the nodeOptions fuse
  // before our first line (measured on 44.9.3; see release-debug-guard.ts).
  // Breaks: the guard starts refusing, restarting for or clearing a variable
  // that only a fuse-less build (dev) can have, so a developer machine that
  // sets it machine-wide cannot start a release bundle run from source.
  it('leaves NODE_EXTRA_CA_CERTS alone: no refusal, no restart, not cleared', () => {
    for (const mayRelaunch of [true, false]) {
      const plan = release(switches(), { NODE_EXTRA_CA_CERTS: '/etc/ssl/corp-ca.pem' }, mayRelaunch);
      expect(plan).toMatchObject({ refused: [], relaunchWithout: [], clearEnv: [] });
    }
    expect(Object.keys(RELEASE_RELAUNCH_ENV)).not.toContain('NODE_EXTRA_CA_CERTS');
  });

  // Breaks: what release-debug-guard.ts (and the CASA 4.1.2 answer) says a
  // release does with NODE_EXTRA_CA_CERTS — ignores it — stops being true:
  // with the nodeOptions fuse on, Electron passes an administrator's CA to
  // every Node connection (measured on 44.9.3). Turning the fuse on is a
  // decision that has to update those words too.
  it('relies on the nodeOptions fuse being off in every packaged build', () => {
    expect(EXPECTED_FUSES.EnableNodeOptionsEnvironmentVariable).toBe(false);
    expect(desktopPackageJson.build.electronFuses.enableNodeOptionsEnvironmentVariable).toBe(false);
  });
});

describe('relaunchOptions', () => {
  // Breaks: the restart loses the link or file it was opened with (a mailto:
  // second instance hands nothing to the running app), or carries no loop
  // guard and restarts forever.
  it('keeps every argument and puts the loop guard first, before any --', () => {
    expect(relaunchOptions({ argv: ['/opt/Sarv Inbox/sarv-inbox', 'mailto:a@example.com', '--', '/x.ics'], platform: 'win32', env: {} }))
      .toEqual({ args: [`--${RELAUNCHED_WITHOUT_ENV_SWITCH}`, 'mailto:a@example.com', '--', '/x.ics'] });
    expect(relaunchOptions({ argv: ['/Applications/Sarv Inbox.app/Contents/MacOS/Sarv Inbox'], platform: 'darwin', env: { APPIMAGE: '/a.AppImage' } }))
      .toEqual({ args: [`--${RELAUNCHED_WITHOUT_ENV_SWITCH}`] });
  });

  // Breaks on Linux: an AppImage restarts the executable inside its mount,
  // which is gone once this process exits, so the app never comes back.
  it('restarts an AppImage from the AppImage file, and only an absolute one', () => {
    expect(relaunchOptions({ argv: ['/tmp/.mount_x/sarv-inbox', '--updated'], platform: 'linux', env: { APPIMAGE: '/home/u/Sarv-Inbox.AppImage' } }))
      .toEqual({ args: [`--${RELAUNCHED_WITHOUT_ENV_SWITCH}`, '--updated'], execPath: '/home/u/Sarv-Inbox.AppImage' });
    expect(relaunchOptions({ argv: ['/usr/bin/sarv-inbox'], platform: 'linux', env: { APPIMAGE: 'Sarv-Inbox.AppImage' } })).not.toHaveProperty('execPath');
    expect(relaunchOptions({ argv: ['/usr/bin/sarv-inbox'], platform: 'linux', env: {} })).not.toHaveProperty('execPath');
  });
});

describe('planReleaseDebugGuard: a dev build keeps everything', () => {
  // Breaks: `INBOX_DEBUG_PORT=9222 pnpm dev:desktop` (vite.config.ts passes
  // --remote-debugging-port) no longer starts, and every debug variable and
  // log level stops working in dev; or a developer can no longer point a dev
  // run at a test server with --ignore-certificate-errors.
  it('refuses, clears and caps nothing in a dev build', () => {
    const plan = planReleaseDebugGuard({
      releaseBundle: false,
      hasSwitch: switches(...EVERY_SWITCH, ...EVERY_SECURITY_SWITCH),
      env: { ...EVERY_RELAUNCH_ENV, SARV_DEBUG_EXTENSIONS: '1', SARV_PROFILE: '1', DEBUG: '*', NODE_TLS_REJECT_UNAUTHORIZED: '0', SARV_LOG_LEVEL: 'trace' },
      mayRelaunch: true,
    });
    expect(plan).toEqual({ refused: [], relaunchWithout: [], clearEnv: [], logLevel: null });
  });
});

describe('planReleaseDebugGuard: cleared environment', () => {
  // Breaks: one of our own debug switches (keyword verify FETCH, extension
  // log lines that can carry mail, sender-identity tracing, the V8 profiler)
  // or a new one added under the prefix works in a release.
  it('clears every SARV_DEBUG_* variable, including ones added later, and SARV_PROFILE', () => {
    const env = { SARV_DEBUG_EXTENSIONS: '1', SARV_DEBUG_KEYWORDS: '1', SARV_DEBUG_SENDER_IDENTITY: '1', SARV_DEBUG_SOMETHING_NEW: '1', SARV_PROFILE: '1' };
    const plan = release(switches(), env);
    expect(plan.clearEnv.sort()).toEqual(Object.keys(env).sort());
    expect(plan.refused).toEqual([]);
  });

  // Breaks: NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks on
  // every main-process connection that does not set rejectUnauthorized.
  it('clears NODE_TLS_REJECT_UNAUTHORIZED and DEBUG', () => {
    const plan = release(switches(), { NODE_TLS_REJECT_UNAUTHORIZED: '0', DEBUG: '*' });
    expect(plan.clearEnv.sort()).toEqual(['DEBUG', 'NODE_TLS_REJECT_UNAUTHORIZED']);
  });

  // Breaks on Windows: its environment is case-blind, so `sarv_debug_keywords`
  // is the variable a reader of SARV_DEBUG_KEYWORDS gets.
  it('clears a variable whatever its case', () => {
    expect(isClearedInRelease('sarv_debug_keywords')).toBe(true);
    expect(isClearedInRelease('node_tls_reject_unauthorized')).toBe(true);
    const plan = release(switches(), { Sarv_Debug_Keywords: '1' });
    expect(plan.clearEnv).toEqual(['Sarv_Debug_Keywords']);
  });

  // Breaks: the release clears what it must keep — the smoke test's own
  // switch (the CI release gate would then open databases on the runner), the
  // relaunch handoffs, the OS's own variables — or the log level it caps.
  it('keeps every other variable', () => {
    const env = {
      PATH: '/usr/bin', HOME: '/home/u', APPIMAGE: '/a', XDG_DATA_HOME: '/x', SARV_SMOKE_TEST: '1', SARV_SMOKE_TEST_FILE: '/tmp/ok',
      SARVINBOX_KEYCHAIN_RELAUNCH: 't', SARVINBOX_READMODEL_READS: '0', SARV_LOG_LEVEL: 'warn', DEBUGGER: 'x', SARV_DEBUGX: '1',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/corp-ca.pem',
    };
    const plan = release(switches(), env);
    expect(plan.clearEnv).toEqual([]);
    expect(Object.keys(env).filter(isClearedInRelease)).toEqual([]);
  });

  // Breaks: an unset variable (Node hands those to Object.keys as undefined in
  // some spreads) is "deleted", or a relaunch variable is also cleared, and so
  // looks handled in this process, where it was read already.
  it('clears only what is set, and never a relaunch variable', () => {
    const plan = release(switches(), { SARV_DEBUG_KEYWORDS: undefined, NODE_DEBUG: 'x' });
    expect(plan.clearEnv).toEqual([]);
    expect(Object.keys(RELEASE_RELAUNCH_ENV).filter(isClearedInRelease)).toEqual([]);
    expect(Object.keys(RELEASE_CLEARED_ENV).every(isClearedInRelease)).toBe(true);
  });
});

describe('releaseLogLevel', () => {
  // Breaks: SARV_LOG_LEVEL=debug or trace turns a release's app.log into the
  // per-email firehose that can name mail.
  it.each([
    ['trace', 'info'], ['debug', 'info'], ['DEBUG', 'info'], ['Trace', 'info'],
    ['info', 'info'], ['warn', 'warn'], ['WARN', 'warn'], ['error', 'error'],
  ])('runs a release asked for %s at %s', (requested, level) => {
    expect(releaseLogLevel(requested)).toBe(level);
  });

  // Breaks: a typo, an empty value or a prototype key (`constructor`) falls
  // through to the logger's own default, which is debug.
  it.each([[undefined], [''], ['verbose'], ['constructor'], [' warn'], ['4']])('runs a release at info when asked for %j', (requested) => {
    expect(releaseLogLevel(requested)).toBe('info');
  });

  // Breaks: the plan and the cap disagree, so the boot applies another level.
  it('is the level a release plan applies, and a dev plan leaves the level alone', () => {
    expect(release(switches(), { SARV_LOG_LEVEL: 'trace' }).logLevel).toBe('info');
    expect(release(switches(), { SARV_LOG_LEVEL: 'error' }).logLevel).toBe('error');
    expect(release(switches(), {}).logLevel).toBe('info');
    expect(planReleaseDebugGuard({ releaseBundle: false, hasSwitch: switches(), env: { SARV_LOG_LEVEL: 'trace' }, mayRelaunch: true }).logLevel).toBeNull();
  });
});

describe('what a refusal and the level line say', () => {
  // Breaks: the refusal line quotes a value — a --log-file or SSLKEYLOGFILE
  // path names the user through their home folder.
  it('names the switches and variables, never their values', () => {
    const switched = release(switches('log-file', 'remote-debugging-port'), { SSLKEYLOGFILE: '/Users/alice-sentinel/keys.log' });
    const message = refusalMessage(switched.refused);
    expect(message).toContain('--remote-debugging-port');
    expect(message).toContain('--log-file');
    expect(message).not.toContain('alice-sentinel');
    expect(message).toContain('without them');
    expect(refusalMessage(['--js-flags'])).toContain('without it');
    const restarted = release(switches(), { SSLKEYLOGFILE: '/Users/alice-sentinel/keys.log' }, false);
    expect(refusalMessage(restarted.refused)).toContain('SSLKEYLOGFILE');
    expect(refusalMessage(restarted.refused)).not.toContain('alice-sentinel');
  });

  // Breaks: the restart line quotes a value (a key-log path names the user)
  // or says nothing a reader of app.log can act on.
  it('says what a restart is without, never a value', () => {
    const plan = release(switches(), { SSLKEYLOGFILE: '/Users/alice-sentinel/keys.log', NODE_DEBUG: 'http' });
    const line = relaunchMessage(plan.relaunchWithout);
    expect(line).toBe('Restarting without SSLKEYLOGFILE and NODE_DEBUG: a release build does not run with debugging or diagnostics switched on, and these variables are read when the app starts.');
    expect(line).not.toContain('alice-sentinel');
    expect(relaunchMessage(['NODE_DEBUG'])).toContain('this variable is read');
  });

  // Breaks: a refused certificate switch is logged as "debugging or
  // diagnostics switched on", which sends whoever reads app.log looking for
  // the wrong thing — or a debug-only refusal changes its words, which every
  // existing bug report and the release workflow's log are read against.
  it('says a security check was switched off for a security switch, and both when both', () => {
    expect(refusalMessage(['--ignore-certificate-errors']))
      .toBe('Refusing to start: a release build does not run with a security check switched off (--ignore-certificate-errors). Start Sarv Inbox without it.');
    expect(refusalMessage(['--remote-debugging-port']))
      .toBe('Refusing to start: a release build does not run with debugging or diagnostics switched on (--remote-debugging-port). Start Sarv Inbox without it.');
    expect(refusalMessage(['--remote-debugging-port', '--allow-insecure-localhost']))
      .toBe('Refusing to start: a release build does not run with debugging or diagnostics switched on, or with a security check switched off (--remote-debugging-port, --allow-insecure-localhost). Start Sarv Inbox without them.');
  });

  // Breaks: a release's app.log tells a reader to set SARV_LOG_LEVEL=trace,
  // a switch the release ignores.
  it('does not advertise trace or debug in a release', () => {
    expect(logLevelHint(true)).not.toMatch(/trace|debug/);
    expect(logLevelHint(false)).toContain('SARV_LOG_LEVEL=trace');
  });
});

describe('refusalDialog', () => {
  // Breaks: a refused launch says nothing a user can act on, or tells them to
  // drop an option when the cause is a variable set on their computer.
  it('tells a switch to be left off the next launch', () => {
    const { title, message } = refusalDialog(['--remote-debugging-port']);
    expect(title).toBe(REFUSAL_DIALOG_TITLE);
    expect(title).toBe("Sarv Inbox can't start");
    expect(message).toContain('debugging or diagnostic setting that a release of Sarv Inbox does not allow');
    expect(message).toContain('started with the option --remote-debugging-port. Start Sarv Inbox without it.');
    expect(message).not.toContain('environment');
  });

  it('names several switches together', () => {
    expect(refusalDialog(['--enable-logging', '--v', '--log-file']).message)
      .toContain('started with the options --enable-logging, --v and --log-file. Start Sarv Inbox without them.');
  });

  // Breaks: someone whose shortcut carries --ignore-certificate-errors is told
  // it is a debugging setting, or is not told which option to remove.
  it('says a certificate switch turns off a security check, and names it', () => {
    const { title, message } = refusalDialog(['--ignore-certificate-errors']);
    expect(title).toBe(REFUSAL_DIALOG_TITLE);
    expect(message).toContain('started with a setting that turns off a security check, which a release of Sarv Inbox does not allow');
    expect(message).toContain('started with the option --ignore-certificate-errors. Start Sarv Inbox without it.');
    expect(message).not.toContain('debugging');
  });

  // Breaks: a launch with both kinds names only one kind, and the box reads
  // as if removing the debugging option were enough.
  it('names both kinds when a debugging and a security switch are refused together', () => {
    const { message } = refusalDialog(['--remote-debugging-port', '--disable-web-security']);
    expect(message).toContain('a debugging or diagnostic setting and a setting that turns off a security check. A release of Sarv Inbox allows neither');
    expect(message).toContain('the options --remote-debugging-port and --disable-web-security. Start Sarv Inbox without them.');
  });

  // Breaks: a variable is reported as an option, and the user looks for a
  // switch on a shortcut that has none.
  it('tells a variable to be removed from the computer', () => {
    const { message } = refusalDialog(['NODE_DEBUG']);
    expect(message).toContain('The environment variable NODE_DEBUG is set on this computer. Remove it, then start Sarv Inbox again.');
    expect(message).not.toContain('option');
    expect(refusalDialog(['ELECTRON_ENABLE_LOGGING', 'SSLKEYLOGFILE']).message)
      .toContain('The environment variables ELECTRON_ENABLE_LOGGING and SSLKEYLOGFILE are set on this computer. Remove them');
  });

  // Breaks (1.5.3 review): a refusal about debugging variables talks about
  // certificate authorities or NODE_EXTRA_CA_CERTS, which the guard does not
  // refuse (a packaged release never sees that variable: the nodeOptions fuse
  // makes Electron drop it first).
  it('says nothing about extra certificates', () => {
    expect(refusalDialog(['SSLKEYLOGFILE', 'NODE_DEBUG']).message).not.toMatch(/certificate|NODE_EXTRA_CA_CERTS/);
  });

  // Breaks: the box quotes a value — a --log-file or SSLKEYLOGFILE path names
  // the user through their home folder.
  it('names switches and variables both, never a value', () => {
    const switched = release(switches('log-net-log'), { SSLKEYLOGFILE: '/Users/alice-sentinel/keys.log' });
    expect(refusalDialog(switched.refused).message).toContain('--log-net-log');
    expect(refusalDialog(switched.refused).message).not.toContain('alice-sentinel');
    const restarted = release(switches(), { SSLKEYLOGFILE: '/Users/alice-sentinel/keys.log', ELECTRON_LOG_FILE: '/Users/alice-sentinel/e.log' }, false);
    const { message } = refusalDialog([...switched.refused, ...restarted.refused]);
    expect(message).toContain('--log-net-log');
    expect(message).toContain('ELECTRON_LOG_FILE and SSLKEYLOGFILE');
    expect(message).not.toContain('alice-sentinel');
  });
});

describe('refusalDialogAllowed', () => {
  // Breaks: the release workflow's refusal launch (SARV_SMOKE_TEST=1) sits on a
  // modal box on the macOS or Windows runner until the timeout instead of
  // exiting 78 at once.
  it('never shows the box in a smoke launch', () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      expect(refusalDialogAllowed({ smokeTest: true, platform, env: { DISPLAY: ':0' } })).toBe(false);
    }
  });

  // Breaks: a headless Linux launch (no display server) tries to show a box.
  it('never shows the box on Linux without a display', () => {
    expect(refusalDialogAllowed({ smokeTest: false, platform: 'linux', env: {} })).toBe(false);
    expect(refusalDialogAllowed({ smokeTest: false, platform: 'linux', env: { DISPLAY: '' } })).toBe(false);
  });

  // Breaks: someone who double-clicked the app sees it vanish without a word.
  it('shows the box on a desktop', () => {
    expect(refusalDialogAllowed({ smokeTest: false, platform: 'darwin', env: {} })).toBe(true);
    expect(refusalDialogAllowed({ smokeTest: false, platform: 'win32', env: {} })).toBe(true);
    expect(refusalDialogAllowed({ smokeTest: false, platform: 'linux', env: { DISPLAY: ':0' } })).toBe(true);
    expect(refusalDialogAllowed({ smokeTest: false, platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } })).toBe(true);
  });
});
