import { posix } from 'path';

import { isLogLevel, LOG_LEVELS, type LogLevel } from '@sarvinbox/core';

/**
 * What a RELEASE build does with the debugging and diagnostic entry points that
 * Chromium, Electron, Node and our own code read from the command line and the
 * environment (CASA 6.2.1: debug modes off in production), and with the
 * command-line switches that turn a security check off (CASA 4.1.2: only
 * trusted certificates). Dev builds keep every one of them: `INBOX_DEBUG_PORT`
 * → `--remote-debugging-port`, `SARV_LOG_LEVEL=trace`, the `SARV_DEBUG_*`
 * switches.
 *
 * Four answers, chosen from what was measured on this app's Electron (44.9)
 * in a scratch app, never from the docs alone:
 *
 * - REFUSE TO START (log one line, exit {@link RELEASE_DEBUG_REFUSED_EXIT_CODE})
 *   for every command-line SWITCH that turns on a debug output, attaches a
 *   debugger ({@link RELEASE_REFUSED_SWITCHES}) or turns off a certificate or
 *   same-origin check ({@link RELEASE_REFUSED_SECURITY_SWITCHES}): a person
 *   passed it to this launch on purpose, and leaving it off is theirs to do.
 *   Removing a switch from `app.commandLine` happens to beat the DevTools
 *   server today, but startup tracing has already begun by then, and refusing
 *   does not depend on which of them Chromium reads when, in this Electron or
 *   the next. Nor can the refusal wait for `ready` to show its box
 *   on Linux: by `ready` the DevTools port is already open (measured).
 * - RESTART ONCE WITHOUT the environment variables that are read when the
 *   process starts ({@link RELEASE_RELAUNCH_ENV}). Deleting one from
 *   `process.env` does not undo it in this process (measured: NODE_DEBUG was
 *   parsed at startup and stayed on; Chromium's log file was already open),
 *   but the process `app.relaunch` starts inherits the environment without it
 *   (measured on macOS: none of the five reached the restart, SSLKEYLOGFILE
 *   wrote no key, and a mailto: second instance restarted this way still
 *   handed its link to the running app). Refusing them instead locked out
 *   every launch on a machine where a developer or an administrator sets one
 *   machine-wide: the updater's restart, every mailto:/webcal:/.ics hand-off.
 *   The restart carries {@link RELAUNCHED_WITHOUT_ENV_SWITCH}, the loop guard:
 *   a restart that still has one is refused, as is the smoke launch (its
 *   harness waits on this very process).
 * - CLEAR from `process.env`, before any other module loads, the variables
 *   whose readers look them up when they use them: our own `SARV_DEBUG_*` and
 *   `SARV_PROFILE`, `DEBUG` (the `debug` package in bundled dependencies) and
 *   `NODE_TLS_REJECT_UNAUTHORIZED` (Node reads it per connection; measured: a
 *   connection after the delete verifies its certificate again).
 * - CAP `SARV_LOG_LEVEL` at info: it may lower a release to warn or error,
 *   never raise it to debug or trace.
 *
 * The certificate switches, measured with a server whose certificate was
 * signed by a CA nothing trusts: `--ignore-certificate-errors` made Chromium
 * accept it for `net.fetch` and for a window's page, and
 * `--ignore-certificate-errors-spki-list=<its key's hash>` for `net.fetch`
 * (Chrome demands `--user-data-dir` alongside it; Electron does not);
 * `--allow-insecure-localhost` made a window load it from localhost without a
 * `certificate-error`. `--disable-web-security` let a window's page read
 * another origin's response that sent no CORS header. None of them changed a
 * Node connection (mail, OAuth tokens), which kept refusing that server.
 *
 * Not the guard's to decide: `NODE_EXTRA_CA_CERTS`. The guard neither refuses
 * nor clears it, and a packaged release never has it. Packaged builds burn the
 * nodeOptions fuse off (apps/desktop/package.json `electronFuses`,
 * `enableNodeOptionsEnvironmentVariable: false`, verified in every binary by
 * scripts/verify-fuses.mjs), and with that fuse off Electron removes the
 * variable from the environment before our first line runs, so Node loads no
 * extra certificate authority. Measured on Electron 44.9.3 (macOS) with that
 * fuse off: `process.env` no longer had it, `tls.getCACertificates('extra')`
 * was empty, and a server whose certificate that CA signed was refused; with
 * the fuse on, the same server was accepted. So a release's Node connections
 * (mail, OAuth tokens, the Gmail API) trust Node's bundled public CA list,
 * plus an account's approved certificate where the user approved one
 * (resolveTlsOptions), whatever the machine sets. A dev build, whose Electron
 * has no fuses burnt in, still honours the variable. The app never names or
 * sets one of its own (packages/core/test/unit/utils/tls-guard.test.ts).
 *
 * Left alone, because they expose nothing beyond Chromium's and Electron's own
 * internals and attach nothing: `ELECTRON_ENABLE_STACK_DUMPING` (native frames
 * on a crash), `ELECTRON_DEBUG_NOTIFICATIONS` (notification ids, and only into
 * the Chromium log handled above), `ELECTRON_LOG_ASAR_READS` (offsets in our own
 * archive), the `--wait-for-debugger*` / `--*-startup-dialog` pauses (the OS
 * decides who may attach a native debugger, with or without them). The Node
 * inspector is also off by the EnableNodeCliInspectArguments fuse; it is listed
 * below as well so a build that lost the fuse still refuses. Node's own command
 * line options beyond Electron's short allowlist never reach Node (measured:
 * `--heapsnapshot-signal` was ignored, and `--tls-min-v1.0`, `--use-openssl-ca`
 * and `--use-system-ca` left Node's TLS floor and CA store unchanged), and
 * `NODE_USE_SYSTEM_CA` left Node's CA store unchanged. Also left alone, as
 * they turn no check off (measured: Chromium and Node still refused the
 * untrusted server): `--ignore-urlfetcher-cert-requests` (only skips offering
 * a client certificate) and `--ignore-ssl-errors` (not a Chromium switch).
 */

/**
 * The exit code of a release that refused to start (sysexits' EX_CONFIG).
 * scripts/lib/smoke-run.mjs launches every packaged build once with a
 * debugging switch and once with a certificate switch, and expects exactly
 * this code from each; a unit test pins the two together.
 */
export const RELEASE_DEBUG_REFUSED_EXIT_CODE = 78;

/** Command-line switches a release refuses to start with, and what each one does. */
export const RELEASE_REFUSED_SWITCHES: Readonly<Record<string, string>> = {
  'remote-debugging-port': 'opens the Chrome DevTools Protocol on a local port: whoever connects runs script in the app window, preload bridge included, devTools: false or not',
  'remote-debugging-pipe': 'the same protocol over the pipes the launcher hands in (fds 3 and 4)',
  inspect: "the Node inspector on the main process (also off by the EnableNodeCliInspectArguments fuse)",
  'inspect-brk': 'the Node inspector, paused before the first line',
  'inspect-brk-node': 'the Node inspector, paused inside Node bootstrap',
  'inspect-port': "the Node inspector's port",
  'inspect-wait': 'the Node inspector, waiting for a debugger',
  'js-flags': "V8 flags for the main process, applied before our first line: --heap-snapshot-on-oom writes the whole heap (mail, tokens, the database key) to a world-readable file",
  'enable-logging': "Chromium's log, which carries every renderer console line, debug included, to stderr or a file",
  'log-file': "where Chromium's log goes",
  v: "Chromium's verbose logging, which brings renderer console lines back even at --log-level=2",
  vmodule: "Chromium's per-module verbose logging",
  'log-net-log': "Chromium's network log: every request URL, and with --net-log-capture-mode=Everything the Authorization headers",
  'net-log-capture-mode': "how much Chromium's network log records",
  'trace-startup': 'Chromium tracing from before our first line; the trace carries renderer console text',
  'trace-startup-file': 'where the startup trace goes',
  'trace-config-file': 'Chromium tracing from a config file',
  'enable-tracing': 'Chromium tracing at startup',
  'trace-to-console': 'Chromium trace events printed to the console',
  'ssl-key-log-file': "Chromium writes every TLS session key, which decrypts captured mail and sign-in traffic",
};

/**
 * Command-line switches that turn off a security check a release depends on
 * (CASA 4.1.2), refused like {@link RELEASE_REFUSED_SWITCHES} and named apart
 * in what a refusal says. Each was measured on Electron 44.9 (see the header).
 * packages/core/test/unit/utils/tls-guard.test.ts lets this list, and only as
 * entries of it, name a switch that skips verification; nothing may pass one.
 */
export const RELEASE_REFUSED_SECURITY_SWITCHES: Readonly<Record<string, string>> = {
  'ignore-certificate-errors': 'Chromium accepts any certificate, for the app window and for every request main sends through Chromium',
  'ignore-certificate-errors-spki-list': 'Chromium accepts any certificate whose public key is on the given list, whoever issued it',
  'allow-insecure-localhost': 'a window accepts any certificate from a server on this computer',
  'disable-web-security': "turns off the same-origin policy: a window's page reads other sites' responses",
};

/** Whether a refused name (`--switch`) is one of the {@link RELEASE_REFUSED_SECURITY_SWITCHES}. */
export function isRefusedSecuritySwitch(refused: string): boolean {
  return refused.startsWith('--') && Object.prototype.hasOwnProperty.call(RELEASE_REFUSED_SECURITY_SWITCHES, refused.slice(2));
}

/**
 * Environment variables read when the process starts, which a release restarts
 * once without (see the header): what each one does.
 */
export const RELEASE_RELAUNCH_ENV: Readonly<Record<string, string>> = {
  ELECTRON_ENABLE_LOGGING: 'the same as --enable-logging',
  ELECTRON_LOG_FILE: 'the same as --log-file',
  SSLKEYLOGFILE: 'the same as --ssl-key-log-file',
  NODE_DEBUG: "Node's internal debug output, which prints request options, Authorization headers included; parsed when the process starts",
  NODE_DEBUG_NATIVE: "Node's native debug output; parsed when the process starts",
};

/**
 * The relaunch variables an EMPTY value still turns on. Electron asks whether
 * ELECTRON_ENABLE_LOGGING exists, not what it says (measured: `=` alone logged
 * renderer console lines). Node ignores an empty NODE_DEBUG / NODE_DEBUG_NATIVE
 * and Chromium an empty SSLKEYLOGFILE (measured: no key file, no debug output),
 * and ELECTRON_LOG_FILE only says where a log that is off would go.
 */
const EMPTY_VALUE_COUNTS: ReadonlySet<string> = new Set(['ELECTRON_ENABLE_LOGGING']);

/** Whether a relaunch variable is on, as its reader sees it. */
export function relaunchVariableSet(name: string, value: string | undefined): boolean {
  if (value === undefined) return false;
  return value !== '' || EMPTY_VALUE_COUNTS.has(name);
}

/**
 * The switch the one restart carries: a launch that has it is that restart,
 * so a relaunch variable it still has is refused rather than restarted again.
 * Passing it by hand can only make a launch stricter. Every reader of
 * application arguments skips switches (enqueueArgv), so the link or file the
 * restart carries still opens.
 */
export const RELAUNCHED_WITHOUT_ENV_SWITCH = 'sarv-relaunched-without-debug-env';

/** Every `SARV_DEBUG_*` variable is one of our own debug switches; a release clears them all. */
export const APP_DEBUG_ENV_PREFIX = 'SARV_DEBUG_';

/** Variables a release deletes from `process.env` before any other module reads them. */
export const RELEASE_CLEARED_ENV: Readonly<Record<string, string>> = {
  SARV_PROFILE: "the V8 tick profiler (main.ts honours it in dev only; cleared so a release bundle run unpackaged cannot either)",
  DEBUG: "the `debug` package's switch, read by bundled dependencies (electron-updater) when they load",
  NODE_TLS_REJECT_UNAUTHORIZED: "'0' turns off certificate checks on every connection that does not set rejectUnauthorized itself",
};

/** The variable that sets the log level; a release caps it at {@link RELEASE_MOST_VERBOSE_LOG_LEVEL}. */
export const LOG_LEVEL_ENV = 'SARV_LOG_LEVEL';

/** The most a release logs: trace and debug lines are per-item detail that can name mail. */
export const RELEASE_MOST_VERBOSE_LOG_LEVEL: LogLevel = 'info';

/** Whether a release deletes this variable before anything reads it. Case-blind: Windows' environment is. */
export function isClearedInRelease(name: string): boolean {
  const upper = name.toUpperCase();
  return upper.startsWith(APP_DEBUG_ENV_PREFIX) || Object.prototype.hasOwnProperty.call(RELEASE_CLEARED_ENV, upper);
}

/**
 * The log level a release runs at: the requested one when it is info or
 * quieter, info for anything more verbose, unknown or unset. Lower-cased first,
 * as the logger reads it.
 */
export function releaseLogLevel(requested: string | undefined): LogLevel {
  const level = requested?.toLowerCase();
  if (!isLogLevel(level)) return RELEASE_MOST_VERBOSE_LOG_LEVEL;
  return LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(RELEASE_MOST_VERBOSE_LOG_LEVEL) ? level : RELEASE_MOST_VERBOSE_LOG_LEVEL;
}

/** What the launch carried, read from the live process by release-debug-boot.ts. */
export interface ReleaseLaunchInputs {
  /** `isReleaseBundle()`: decided at build time, so nothing at launch can change it. */
  releaseBundle: boolean;
  /** Chromium's own switch parser (`app.commandLine.hasSwitch`), so `-x`, `/x` on Windows and `--` behave as Chromium reads them. */
  hasSwitch(name: string): boolean;
  env: Readonly<Record<string, string | undefined>>;
  /**
   * Whether this launch may restart itself without the relaunch variables:
   * not when it IS that restart ({@link RELAUNCHED_WITHOUT_ENV_SWITCH}), and
   * not in the smoke launch, whose harness waits on this process's exit.
   */
  mayRelaunch: boolean;
}

/** What release-debug-boot.ts does, decided without touching the process. */
export interface ReleaseDebugPlan {
  /** What the launch carried that a release refuses to run with (`--switch` or `VARIABLE`, names only). Empty in dev. */
  refused: string[];
  /**
   * The relaunch variables to delete before restarting once without them
   * (names only; an empty one that is present is deleted too, so the restart
   * inherits none). Empty when nothing needs a restart, when the launch is
   * refused, and in dev.
   */
  relaunchWithout: string[];
  /** Variables to delete from `process.env`, as the environment spells them. Empty in dev. */
  clearEnv: string[];
  /** The log level a release runs at, also written back to `SARV_LOG_LEVEL` for worker threads; null in dev (unchanged). */
  logLevel: LogLevel | null;
}

/**
 * Decide what a launch may keep. A dev build keeps everything. A refused
 * switch is all a refusal names: once it is left off, the next launch restarts
 * without any relaunch variable by itself.
 */
export function planReleaseDebugGuard(inputs: ReleaseLaunchInputs): ReleaseDebugPlan {
  if (!inputs.releaseBundle) return { refused: [], relaunchWithout: [], clearEnv: [], logLevel: null };
  const clearEnv = Object.keys(inputs.env).filter((name) => inputs.env[name] !== undefined && isClearedInRelease(name));
  const logLevel = releaseLogLevel(inputs.env[LOG_LEVEL_ENV]);
  const switches = [...Object.keys(RELEASE_REFUSED_SWITCHES), ...Object.keys(RELEASE_REFUSED_SECURITY_SWITCHES)]
    .filter((name) => inputs.hasSwitch(name))
    .map((name) => `--${name}`);
  if (switches.length > 0) return { refused: switches, relaunchWithout: [], clearEnv, logLevel };
  const relaunchNames = Object.keys(RELEASE_RELAUNCH_ENV);
  const on = relaunchNames.filter((name) => relaunchVariableSet(name, inputs.env[name]));
  if (on.length === 0) return { refused: [], relaunchWithout: [], clearEnv, logLevel };
  if (!inputs.mayRelaunch) return { refused: on, relaunchWithout: [], clearEnv, logLevel };
  return { refused: [], relaunchWithout: relaunchNames.filter((name) => inputs.env[name] !== undefined), clearEnv, logLevel };
}

/**
 * How the one restart is started: the same arguments, the loop guard first
 * (before any `--`, so Chromium reads it as a switch). On Linux an AppImage
 * restarts the AppImage file itself (`APPIMAGE`), as electron-updater does:
 * the executable running now lives in the image's mount, which goes away with
 * this process.
 */
export function relaunchOptions(facts: {
  argv: readonly string[];
  platform: string;
  env: Readonly<Record<string, string | undefined>>;
}): { args: string[]; execPath?: string } {
  const args = [`--${RELAUNCHED_WITHOUT_ENV_SWITCH}`, ...facts.argv.slice(1)];
  const appImage = facts.platform === 'linux' ? facts.env['APPIMAGE'] : undefined;
  // posix: an AppImage only ever runs on Linux.
  return appImage && posix.isAbsolute(appImage) ? { args, execPath: appImage } : { args };
}

/** The line a restart writes before it goes: names only, never a value (a path can name the user). */
export function relaunchMessage(names: readonly string[]): string {
  return `Restarting without ${listed(names)}: a release build does not run with debugging or diagnostics switched on, and ${names.length === 1 ? 'this variable is' : 'these variables are'} read when the app starts.`;
}

/** Which kinds of setting a refusal names: debugging or diagnostics, a security check switched off, or both. */
function refusedKinds(refused: readonly string[]): { debug: boolean; security: boolean } {
  return { debug: refused.some((name) => !isRefusedSecuritySwitch(name)), security: refused.some(isRefusedSecuritySwitch) };
}

/** The line a refused launch writes before it exits: names only, never a value (a path can name the user). */
export function refusalMessage(refused: readonly string[]): string {
  const { debug, security } = refusedKinds(refused);
  const why = [
    debug ? 'debugging or diagnostics switched on' : '',
    security ? 'a security check switched off' : '',
  ].filter(Boolean).join(', or with ');
  return `Refusing to start: a release build does not run with ${why} (${refused.join(', ')}). Start Sarv Inbox without ${refused.length === 1 ? 'it' : 'them'}.`;
}

/** The title of the box a refused launch shows. */
export const REFUSAL_DIALOG_TITLE = "Sarv Inbox can't start";

/** `a`, `a and b`, `a, b and c`. */
function listed(names: readonly string[]): string {
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The first sentence of the box: what kind of setting stopped the start. */
function refusalHeadline({ debug, security }: { debug: boolean; security: boolean }): string {
  if (debug && security) {
    return 'Sarv Inbox was started with a debugging or diagnostic setting and a setting that turns off a security check. A release of Sarv Inbox allows neither, so it has not started.';
  }
  if (security) {
    return 'Sarv Inbox was started with a setting that turns off a security check, which a release of Sarv Inbox does not allow, so it has not started.';
  }
  return 'Sarv Inbox was started with a debugging or diagnostic setting that a release of Sarv Inbox does not allow, so it has not started.';
}

/**
 * What the box a refused launch shows says, in plain words: what was refused
 * (switch and variable NAMES only, never a value: a path names the user) and
 * how to start normally. A switch is left off the next launch; a variable is
 * set on the computer and has to be removed there.
 */
export function refusalDialog(refused: readonly string[]): { title: string; message: string } {
  const switches = refused.filter((name) => name.startsWith('--'));
  const variables = refused.filter((name) => !name.startsWith('--'));
  const lines = [refusalHeadline(refusedKinds(refused))];
  if (switches.length > 0) {
    const one = switches.length === 1;
    lines.push(`It was started with the ${one ? 'option' : 'options'} ${listed(switches)}. Start Sarv Inbox without ${one ? 'it' : 'them'}.`);
  }
  if (variables.length > 0) {
    const one = variables.length === 1;
    lines.push(
      `The environment ${one ? 'variable' : 'variables'} ${listed(variables)} ${one ? 'is' : 'are'} set on this computer. ` +
        `Remove ${one ? 'it' : 'them'}, then start Sarv Inbox again.`,
    );
  }
  return { title: REFUSAL_DIALOG_TITLE, message: lines.join('\n\n') };
}

/**
 * Whether a refused launch may show its box, or only writes its line and
 * exits. Never in the smoke launch (`SARV_SMOKE_TEST` / `--smoke-test`): the
 * release workflow starts each packaged build with a debugging switch and
 * needs exit 78 at once, and the macOS and Windows runners have a desktop a
 * modal box would sit on until the timeout. Never without a display (Linux
 * with neither DISPLAY nor WAYLAND_DISPLAY). Before ready, Electron on Linux
 * prints the box to stderr instead of showing it, which never blocks.
 */
export function refusalDialogAllowed(facts: {
  smokeTest: boolean;
  platform: string;
  env: Readonly<Record<string, string | undefined>>;
}): boolean {
  if (facts.smokeTest) return false;
  if (facts.platform === 'linux' && !facts.env['DISPLAY'] && !facts.env['WAYLAND_DISPLAY']) return false;
  return true;
}

/** How app.log announces the level, so a release's log does not advertise a switch it ignores. */
export function logLevelHint(releaseBundle: boolean): string {
  return releaseBundle
    ? `a release logs at ${RELEASE_MOST_VERBOSE_LOG_LEVEL} at most; SARV_LOG_LEVEL=warn|error lowers it`
    : 'override with SARV_LOG_LEVEL=trace|debug|info|warn|error';
}
