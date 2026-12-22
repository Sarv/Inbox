import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RELAUNCHED_WITHOUT_ENV_SWITCH, RELEASE_DEBUG_REFUSED_EXIT_CODE } from '../../../electron/utils/release-debug-guard';

/**
 * Applying the release debug plan at startup (CASA 6.2.1). The decisions are
 * tested in utils/release-debug-guard.test.ts; this is the part that touches
 * the process: exiting, restarting, deleting variables, setting the level,
 * and the line app.log gets (the real file logger, writing to a temporary
 * userData folder).
 *
 * What breaks if this goes red: a shipped app starts with a debugging switch,
 * keeps a debug variable for its readers, or logs at debug — or a machine
 * that sets a debug variable machine-wide can never start it, or a refused
 * launch leaves no trace in app.log — or a dev run loses them.
 */

const order: string[] = [];
const userData = mkdtempSync(join(tmpdir(), 'sarvinbox-release-guard-'));
const electron = vi.hoisted(() => ({
  app: {
    commandLine: { hasSwitch: vi.fn((_name: string) => false) },
    exit: vi.fn(),
    relaunch: vi.fn((_options?: unknown): unknown => undefined),
    getPath: vi.fn((_name: string) => ''),
  },
  dialog: { showErrorBox: vi.fn() },
}));
const devMode = vi.hoisted(() => ({ isReleaseBundle: vi.fn(() => true) }));
vi.mock('electron', () => electron);
vi.mock('../../../electron/utils/dev-mode', () => devMode);

const TOUCHED = [
  'SARV_SMOKE_TEST', 'DISPLAY', 'SARV_LOG_LEVEL', 'SARV_DEBUG_EXTENSIONS', 'SARV_DEBUG_KEYWORDS', 'SARV_PROFILE', 'NODE_TLS_REJECT_UNAUTHORIZED', 'DEBUG',
  'NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'SSLKEYLOGFILE', 'ELECTRON_ENABLE_LOGGING', 'ELECTRON_LOG_FILE', 'NODE_EXTRA_CA_CERTS',
];
/** app.log in the test's userData folder, or '' when nothing wrote it. */
const appLog = () => (existsSync(join(userData, 'app.log')) ? readFileSync(join(userData, 'app.log'), 'utf8') : '');
/** A command line carrying exactly these switches. */
const withSwitches = (...names: string[]) => electron.app.commandLine.hasSwitch.mockImplementation((name) => names.includes(name));
let savedEnv: Record<string, string | undefined>;
let exitSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  savedEnv = Object.fromEntries(TOUCHED.map((name) => [name, process.env[name]]));
  for (const name of TOUCHED) delete process.env[name];
  electron.app.commandLine.hasSwitch.mockReset().mockReturnValue(false);
  order.length = 0;
  electron.app.exit.mockReset().mockImplementation((code?: number) => { order.push(`exit ${code}`); });
  electron.app.relaunch.mockReset().mockImplementation(() => { order.push('relaunch'); });
  electron.app.getPath.mockReset().mockReturnValue(userData);
  rmSync(join(userData, 'app.log'), { force: true });
  electron.dialog.showErrorBox.mockReset().mockImplementation(() => { order.push('box'); });
  // A display, so the box is allowed on a Linux test runner too.
  process.env['DISPLAY'] = ':0';
  devMode.isReleaseBundle.mockReset().mockReturnValue(true);
  // app.exit is mocked and returns, so the boot's fallback runs: keep it from
  // ending the test run.
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterAll(() => {
  rmSync(userData, { recursive: true, force: true });
});

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  exitSpy.mockRestore();
  errorSpy.mockRestore();
  warnSpy.mockRestore();
});

/** Load the boot as main.ts does, then the core instance it configured. */
async function boot() {
  await import('../../../electron/release-debug-boot');
  return import('@sarvinbox/core');
}

describe('release-debug-boot in a release', () => {
  // THE finding: a release launched with --remote-debugging-port must stop
  // before any window, IPC handler or DevTools server exists.
  it('exits with the refusal code when launched with a debugging switch', async () => {
    electron.app.commandLine.hasSwitch.mockImplementation((name) => name === 'remote-debugging-port');
    await boot();
    expect(electron.app.exit).toHaveBeenCalledWith(RELEASE_DEBUG_REFUSED_EXIT_CODE);
    expect(exitSpy).toHaveBeenCalledWith(RELEASE_DEBUG_REFUSED_EXIT_CODE);
    const lines = errorSpy.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(lines.some((line: string) => line.includes('[ERROR] [release-guard]') && line.includes('--remote-debugging-port'))).toBe(true);
  });

  // THE 1.5.4 finding (CASA 4.1.2): a release launched with
  // --ignore-certificate-errors accepted any certificate for its window and
  // Chromium's requests. Breaks: it starts, or its refusal is logged and
  // shown as a debugging setting.
  it('exits with the refusal code when launched with a certificate switch, saying a security check was off', async () => {
    withSwitches('ignore-certificate-errors');
    await boot();
    expect(electron.app.exit).toHaveBeenCalledWith(RELEASE_DEBUG_REFUSED_EXIT_CODE);
    expect(appLog()).toContain('[ERROR] [release-guard] Refusing to start: a release build does not run with a security check switched off (--ignore-certificate-errors)');
    const [, message] = electron.dialog.showErrorBox.mock.calls[0] as [string, string];
    expect(message).toContain('turns off a security check');
    expect(message).toContain('--ignore-certificate-errors');
    expect(order).toEqual(['box', `exit ${RELEASE_DEBUG_REFUSED_EXIT_CODE}`]);
  });

  // Breaks: a refused start is silent for someone who double-clicked the app.
  it('shows the box naming the switch, before it exits', async () => {
    electron.app.commandLine.hasSwitch.mockImplementation((name) => name === 'remote-debugging-port');
    await boot();
    expect(electron.dialog.showErrorBox).toHaveBeenCalledTimes(1);
    const [title, message] = electron.dialog.showErrorBox.mock.calls[0] as [string, string];
    expect(title).toBe("Sarv Inbox can't start");
    expect(message).toContain('--remote-debugging-port');
    expect(order).toEqual(['box', `exit ${RELEASE_DEBUG_REFUSED_EXIT_CODE}`]);
  });

  // THE review finding (1.5.3). Breaks: the refusal reaches only stderr —
  // which nobody sees for a double-clicked app, and on Linux is where the
  // "box" goes before ready — and app.log, the file a bug report carries,
  // says nothing. Names only: a value can name the user.
  it('writes the refusal to app.log before it exits, names only', async () => {
    withSwitches('remote-debugging-port', 'log-file');
    await boot();
    const log = appLog();
    expect(log).toMatch(/^\[\d{4}-\d{2}-\d{2} [\d:.]+\] \[ERROR\] \[release-guard\] Refusing to start: .*\(--remote-debugging-port, --log-file\)/);
    expect(log.trim().split('\n')).toHaveLength(1);
  });

  // Breaks: the release workflow's refusal launch waits on a modal box on the
  // macOS or Windows runner instead of exiting 78 at once.
  it('exits without the box in a smoke launch', async () => {
    process.env['SARV_SMOKE_TEST'] = '1';
    electron.app.commandLine.hasSwitch.mockImplementation((name) => name === 'remote-debugging-port');
    await boot();
    expect(electron.dialog.showErrorBox).not.toHaveBeenCalled();
    expect(electron.app.exit).toHaveBeenCalledWith(RELEASE_DEBUG_REFUSED_EXIT_CODE);
  });

  // Breaks: a box that cannot be shown keeps the refused app from exiting.
  it('still exits when the box cannot be shown', async () => {
    electron.dialog.showErrorBox.mockImplementation(() => { throw new Error('no display'); });
    electron.app.commandLine.hasSwitch.mockImplementation((name) => name === 'remote-debugging-pipe');
    await boot();
    expect(electron.app.exit).toHaveBeenCalledWith(RELEASE_DEBUG_REFUSED_EXIT_CODE);
  });

  // Changed deliberately (1.5.3 review): a variable read before our first
  // line used to be refused (exit 78) like a switch. That locked every launch
  // out on a machine that sets one machine-wide; the launch now restarts once
  // without it. Breaks: NODE_DEBUG (it prints Authorization headers) stays on
  // because this process keeps running with it, or the restart inherits it,
  // or loses the arguments it was opened with, or carries no loop guard.
  it('restarts once without a variable read when the process starts', async () => {
    process.env['NODE_DEBUG'] = 'http,tls';
    process.env['SSLKEYLOGFILE'] = '/Users/alice-sentinel/keys.log';
    const argv = process.argv;
    process.argv = ['/opt/Sarv Inbox/sarv-inbox', 'mailto:a@example.com'];
    try {
      await boot();
    } finally {
      process.argv = argv;
    }
    expect(process.env['NODE_DEBUG']).toBeUndefined();
    expect(process.env['SSLKEYLOGFILE']).toBeUndefined();
    expect(electron.app.relaunch).toHaveBeenCalledWith({ args: [`--${RELAUNCHED_WITHOUT_ENV_SWITCH}`, 'mailto:a@example.com'] });
    expect(order).toEqual(['relaunch', 'exit 0']);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(electron.dialog.showErrorBox).not.toHaveBeenCalled();
    // One line in app.log saying why the app restarted, names only.
    expect(appLog()).toContain('[WARN] [release-guard] Restarting without SSLKEYLOGFILE and NODE_DEBUG');
    expect(appLog()).not.toContain('alice-sentinel');
  });

  // Breaks: the restart still has the variable (the environment did not drop
  // it) and restarts again, forever, or starts with it.
  it('refuses in the restart itself when the variable is still there', async () => {
    process.env['NODE_DEBUG'] = 'http';
    withSwitches(RELAUNCHED_WITHOUT_ENV_SWITCH);
    await boot();
    expect(electron.app.relaunch).not.toHaveBeenCalled();
    expect(electron.app.exit).toHaveBeenCalledWith(RELEASE_DEBUG_REFUSED_EXIT_CODE);
    expect(electron.dialog.showErrorBox).toHaveBeenCalledWith("Sarv Inbox can't start", expect.stringContaining('The environment variable NODE_DEBUG is set on this computer'));
    expect(appLog()).toContain('[ERROR] [release-guard] Refusing to start: a release build does not run with debugging or diagnostics switched on (NODE_DEBUG)');
  });

  // Breaks: the release workflow's smoke launch, whose harness waits on this
  // very process, exits 0 into a restart it cannot see.
  it('refuses instead of restarting in a smoke launch', async () => {
    process.env['SARV_SMOKE_TEST'] = '1';
    process.env['ELECTRON_ENABLE_LOGGING'] = '';
    await boot();
    expect(electron.app.relaunch).not.toHaveBeenCalled();
    expect(electron.app.exit).toHaveBeenCalledWith(RELEASE_DEBUG_REFUSED_EXIT_CODE);
  });

  // Breaks: a restart Electron could not schedule leaves this process
  // running with what it read at startup, or ends it silently with exit 0.
  it.each([
    ['declined', () => false],
    ['throws', () => { throw new Error('no helper'); }],
  ])('refuses when the restart is %s', async (_how, relaunch) => {
    process.env['NODE_DEBUG'] = 'http';
    electron.app.relaunch.mockImplementation(relaunch as () => unknown);
    await boot();
    expect(electron.app.exit).toHaveBeenCalledWith(RELEASE_DEBUG_REFUSED_EXIT_CODE);
    expect(electron.app.exit).not.toHaveBeenCalledWith(0);
    expect(electron.dialog.showErrorBox).toHaveBeenCalledTimes(1);
  });

  // The 1.5.3 review decision, corrected in 1.5.4: the guard leaves
  // NODE_EXTRA_CA_CERTS alone, but that is not what makes a release ignore
  // it — a packaged release never has it (the nodeOptions fuse makes Electron
  // drop it before this module runs; measured, see release-debug-guard.ts).
  // Breaks: a machine that sets it machine-wide cannot start a build without
  // the fuse (a release bundle run from source), or restarts it for nothing;
  // an empty debug variable, which its reader ignores, costs a restart.
  it('starts normally with NODE_EXTRA_CA_CERTS, leaving it in place, and with an empty NODE_DEBUG', async () => {
    process.env['NODE_EXTRA_CA_CERTS'] = '/etc/ssl/corp-ca.pem';
    process.env['NODE_DEBUG'] = '';
    await boot();
    expect(electron.app.exit).not.toHaveBeenCalled();
    expect(electron.app.relaunch).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.env['NODE_EXTRA_CA_CERTS']).toBe('/etc/ssl/corp-ca.pem');
    expect(appLog()).toBe('');
  });

  // Breaks: a switch (passed on purpose) is turned into a restart, or the
  // refusal names a variable the next launch will restart without anyway.
  it('refuses a switch outright, even with a relaunch variable set', async () => {
    process.env['SSLKEYLOGFILE'] = '/tmp/keys';
    withSwitches('remote-debugging-port');
    await boot();
    expect(electron.app.relaunch).not.toHaveBeenCalled();
    expect(electron.app.exit).toHaveBeenCalledWith(RELEASE_DEBUG_REFUSED_EXIT_CODE);
    expect(appLog()).not.toContain('SSLKEYLOGFILE');
  });

  // Breaks: an ordinary launch of a release is refused.
  it('starts normally without one', async () => {
    await boot();
    expect(electron.app.exit).not.toHaveBeenCalled();
    expect(electron.dialog.showErrorBox).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  // Breaks: our own debug switches, the `debug` package's and Node's
  // certificate-check override reach their readers in a release.
  it('deletes the debug and TLS-override variables before anything reads them', async () => {
    Object.assign(process.env, { SARV_DEBUG_EXTENSIONS: '1', SARV_DEBUG_KEYWORDS: '1', SARV_PROFILE: '1', DEBUG: '*', NODE_TLS_REJECT_UNAUTHORIZED: '0' });
    const core = await boot();
    for (const name of ['SARV_DEBUG_EXTENSIONS', 'SARV_DEBUG_KEYWORDS', 'SARV_PROFILE', 'DEBUG', 'NODE_TLS_REJECT_UNAUTHORIZED']) {
      expect(process.env[name], name).toBeUndefined();
    }
    // The reader of SARV_DEBUG_EXTENSIONS now sees it off.
    expect(core.extensionDebugEnabled()).toBe(false);
    expect(electron.app.exit).not.toHaveBeenCalled();
    // Named (never valued) in one line, so a confused developer can see why.
    const warned = warnSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(warned).toContain('SARV_DEBUG_KEYWORDS');
    expect(warned).not.toContain('*');
  });

  // Breaks: SARV_LOG_LEVEL=trace turns a release's app.log into the per-email
  // firehose; and worker threads, which copy the environment, start at debug.
  it('caps SARV_LOG_LEVEL at info, in the logger and in the environment', async () => {
    process.env['SARV_LOG_LEVEL'] = 'trace';
    const core = await boot();
    expect(core.getLogLevel()).toBe('info');
    expect(process.env['SARV_LOG_LEVEL']).toBe('info');
  });

  // Breaks: a release with no level set runs at the logger's default, debug,
  // until main.ts gets round to lowering it.
  it('sets info when no level is given', async () => {
    const core = await boot();
    expect(core.getLogLevel()).toBe('info');
    expect(process.env['SARV_LOG_LEVEL']).toBe('info');
  });

  // Breaks: a user who asked a release for less logging gets info anyway.
  it('keeps a quieter level', async () => {
    process.env['SARV_LOG_LEVEL'] = 'warn';
    const core = await boot();
    expect(core.getLogLevel()).toBe('warn');
  });
});

describe('release-debug-boot in a dev build', () => {
  // Breaks: `INBOX_DEBUG_PORT` (→ --remote-debugging-port), SARV_LOG_LEVEL and
  // the SARV_DEBUG_* switches stop working in development.
  it('changes nothing', async () => {
    devMode.isReleaseBundle.mockReturnValue(false);
    electron.app.commandLine.hasSwitch.mockReturnValue(true);
    Object.assign(process.env, { SARV_LOG_LEVEL: 'trace', SARV_DEBUG_EXTENSIONS: '1', NODE_DEBUG: 'tls', NODE_TLS_REJECT_UNAUTHORIZED: '0' });
    const core = await boot();
    expect(electron.app.exit).not.toHaveBeenCalled();
    expect(electron.app.relaunch).not.toHaveBeenCalled();
    expect(process.env['NODE_DEBUG']).toBe('tls');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.env['SARV_LOG_LEVEL']).toBe('trace');
    expect(process.env['SARV_DEBUG_EXTENSIONS']).toBe('1');
    expect(process.env['NODE_TLS_REJECT_UNAUTHORIZED']).toBe('0');
    expect(core.getLogLevel()).toBe('trace');
    expect(core.extensionDebugEnabled()).toBe(true);
  });
});

describe('where main.ts runs it', () => {
  // Breaks: another module's top level runs first — it could read a debug
  // variable before it is cleared, or open something before a refusal. A
  // bare import is also one import/order and eslint --fix never move.
  it('is the second thing main.ts imports, right after app-identity, as a bare import', () => {
    const source = readFileSync(join(__dirname, '../../../electron/main.ts'), 'utf8');
    const imports = source.split('\n').filter((line) => /^import\s/.test(line));
    expect(imports.slice(0, 2)).toEqual(["import './app-identity';", "import './release-debug-boot';"]);
  });
});
