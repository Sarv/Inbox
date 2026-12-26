/**
 * File Logger (dev AND release)
 *
 * Tees the main-process console output to a rolling `app.log` in the userData
 * dir (next to sarvinbox.db), capped at 20 MB — once past the cap the oldest
 * half is dropped so it never grows unbounded. Enabled in BOTH dev and packaged
 * builds so a shipped release has a log to attach to bug reports; safe to ship
 * because every line is run through redactSecrets() first (no passwords/tokens)
 * and has the home folder written as `~` (an absolute path names the user), and
 * in a release run through redactEmailAddresses() and redactAccountIds() too
 * (CASA L-7: account and sender addresses are mailbox data, and an account id
 * spells out its owner's address). Dev keeps the addresses and ids — the
 * developer debugs from the dev app.log. The file (and its rotated sibling) is
 * readable by the owner only (0600).
 *
 * NOTE: previously this gated on `!app.isPackaged`, but this dev setup runs a
 * renamed Electron binary and `app.isPackaged` misreports `true` in dev — which
 * silently disabled logging locally. It's now unconditional (bounded + redacted),
 * which also gives release logs. In dev the file is gitignored via `*.log`.
 */

import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, renameSync, statSync, unlinkSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { inspect } from 'util';

import { failureCause, isLogLevel, redactAccountIds, redactEmailAddresses, redactHomeDir, redactSecrets, toOneLine } from '@sarvinbox/core';
import { app } from 'electron';
import pino from 'pino';

import { sendToWindow } from '../shared';

const MAX_BYTES = 20 * 1024 * 1024; // 20 MB hard cap on the file

// app.log names the user's accounts, folders and correspondents: owner-only.
// Honoured on macOS/Linux; on Windows (NTFS ACLs) it is a harmless no-op.
const LOG_FILE_MODE = 0o600;

// A renderer-forwarded record is untrusted text. Its message is capped at 8 KB
// (characters) in the file: enough for any real log line or stack, small
// enough that a runaway or hostile renderer can't fill the 20 MB cap — and
// push the main process's own trail out of the file — with a handful of calls.
// The whole record is redacted BEFORE the cut, so a secret or address
// straddling it is replaced whole, never half-written. That redaction is a
// linear scan, but address-matching costs ~150 ms per MB in the worst case, so
// a record over 64 KB (no real log line is) is not scanned or written at all:
// a one-line note with its size takes its place. A name over 64 characters
// is dropped too (the renderer's are '' or a short component label).
const MAX_EXTERNAL_TEXT = 8 * 1024;
const MAX_EXTERNAL_RECORD = 64 * 1024;
const MAX_EXTERNAL_NAME = 64;

// The core `createLogger` already prints `[timestamp] [LEVEL] [name] `. Capture
// the LEVEL (so a logger.trace/debug line keeps its true level, not the console
// method it rode in on) AND the NAME, then strip the prefix so the file gets one
// consistently-stamped line. Raw console.log calls (no such prefix) fall back to
// the console-method level below and have no name.
//
// The name used to be captured and thrown away, which quietly broke the one thing
// app.log is for. Every component logger — `[imap-pool]`, `[body-prefetch]`,
// `[inline-image-backfill]` — arrived at the file anonymous, so `grep` by
// component found nothing and the only names left were the ones a few call sites
// happened to repeat inside their message text. Debugging a multi-account install
// was guesswork: two accounts' backfills write identical lines, and there was
// nothing in the file to tell them apart.
const LOGGER_PREFIX =
  /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] \[([A-Z]+)\] \[([^\]]+)\] /;

// Map the console method to a level label consistent with the core logger
// (console.log carries INFO-level messages).
const LEVEL_BY_METHOD: Record<string, string> = {
  log: 'INFO',
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
  debug: 'DEBUG',
};

let active = false;
let logPath = '';
let bytesWritten = 0;
// Release runs: also redact email addresses and account ids from every line (set at init).
let redactAddresses = false;
// The user's home folder, written as `~` in every line (read once at init).
let home: string | undefined;
// pino's async file destination (sonic-boom): NON-blocking writes. Replaces the
// old synchronous appendFileSync per line, which stalled the main-process event
// loop on every flush — the whole point of moving to pino's engine. Null while
// file logging is off (see stopFileLogging).
type LogStream = ReturnType<typeof pino.destination>;
let stream: LogStream | null = null;
// The stream gets one chunk at a time; the lines that come in meanwhile wait
// here. So whatever has not been handed over yet is OURS to write at shutdown,
// with a plain write that fails when the disk is full. The stream's own
// flushSync does not: it repeats a failed write for ever (every error but
// "busy"), and a full disk froze the whole app in it.
let waiting: string[] = [];
let handedOver = 0; // lines in the chunk the stream is writing now
let streamBusy = false;
// While the file cannot be written: how many lines it is missing, and the timer
// that tries again.
let missingLines = 0;
let recovering = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
const RETRY_MS = 60_000;
// Once true, console output goes ONLY to app.log, not the terminal. Flipped on
// shutdown so Electron's ~1s of graceful-teardown logs don't spray onto the
// terminal after the shell prompt has already returned (the "stuck" command line).
let terminalMuted = false;

/** Stop tee-ing console output to the terminal (app.log keeps recording). Called
 *  at the very start of shutdown so Ctrl+C leaves a clean, usable prompt. */
export function muteTerminalOutput(): void {
  terminalMuted = true;
}

/**
 * Formatted timestamp in local timezone, matching the core logger style.
 */
function timestamp(): string {
  const d = new Date();
  const p = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/**
 * Render a single console argument to a string (objects/errors included).
 */
function render(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return arg.stack ?? arg.message;
  return inspect(arg, { depth: 4, breakLength: Infinity });
}

/** The redaction every line gets before it is written: secrets and the home
 *  folder always, email addresses and account ids too in a release run. */
function scrubWith(text: string, rules: { redactAddresses: boolean; home: string | undefined }): string {
  const safe = redactHomeDir(redactSecrets(text), rules.home);
  return rules.redactAddresses ? redactAccountIds(redactEmailAddresses(safe)) : safe;
}

/** {@link scrubWith} under the rules initFileLogger set. */
function scrub(text: string): string {
  return scrubWith(text, { redactAddresses, home });
}

/** The user's home folder, or undefined where it cannot be read. */
function readHome(): string | undefined {
  try { return homedir(); } catch { return undefined; }
}

/** Where app.log lives: beside the databases in the userData folder. */
function appLogPath(): string {
  return join(app.getPath('userData'), 'app.log');
}

/** One line of app.log: `[time] [LEVEL] [name] message`, the name left out when there is none. */
function logLine(level: string, name: string | undefined, message: string): string {
  return `[${timestamp()}] [${level}] ${name ? `[${name}] ` : ''}${message}\n`;
}

/**
 * Restrict app.log and its rotated sibling to the owner. A file created by
 * this logger already is (the destination is opened with LOG_FILE_MODE), but
 * one left by an older version was created 0644, and a rename keeps the mode
 * it had. Regular files only: a symlink is not followed (its target is not
 * ours to change) and a directory squatting on the name is left alone.
 * Best-effort: a missing file or a filesystem without POSIX modes is not an
 * error worth surfacing.
 */
function restrictLogFileModes(path = logPath): void {
  for (const file of [path, `${path}.1`]) {
    try {
      if (lstatSync(file).isFile()) chmodSync(file, LOG_FILE_MODE);
    } catch { /* missing, or no POSIX modes here — best-effort */ }
  }
}

/** `text` cut to `max` characters, saying so when it was. */
function capLength(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [truncated]`;
}

/**
 * When the file exceeds the cap, ROTATE it: keep one previous file (`app.log.1`)
 * via a cheap O(1) rename and start a fresh `app.log`. This deliberately avoids
 * the old approach's synchronous `readFileSync` of the whole 20 MB + 10 MB
 * `writeFileSync`, which blocked the main-process event loop (IPC/IMAP/UI stall)
 * every time the cap was hit. Total on-disk footprint is bounded at ~2×MAX (the
 * live file plus one archive). Best-effort — any I/O failure is swallowed so
 * logging never crashes the app.
 */
function trimIfNeeded(): void {
  try {
    const rotated = `${logPath}.1`;
    try { if (existsSync(rotated)) unlinkSync(rotated); } catch { /* ignore */ }
    renameSync(logPath, rotated);
    bytesWritten = 0;
    // sonic-boom keeps writing to the old (renamed) fd until reopen() points it
    // back at the original path → a fresh app.log. O(1), no giant read/write.
    stream?.reopen();
    // The archive keeps whatever mode it had — tighten a legacy 0644 one.
    restrictLogFileModes();
  } catch {
    // ignore
  }
}

/** Whether a failed write means there is no room left (the disk, or the user's
 *  quota on it), as opposed to a file or folder that cannot be written. */
function isDiskFull(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
}

/** Hand the waiting lines to the stream, unless it is still busy with the last ones. */
function pump(): void {
  if (!stream || streamBusy || waiting.length === 0) return;
  const target = stream;
  const chunk = waiting.join('');
  handedOver = waiting.length;
  waiting = [];
  streamBusy = true;
  try { target.write(chunk); } catch (error) { stopFileLogging(target, error); }
}

/** Whether lines are written now. One that is not, because the file cannot be
 *  written, is counted, so the file can say later how many it is missing. */
function takesLines(): boolean {
  if (!active) return false;
  if (!stream) missingLines += 1;
  return stream !== null;
}

/** Queue one finished line, and rotate the file once it is over the cap. */
function enqueue(line: string): void {
  waiting.push(line);
  bytesWritten += Buffer.byteLength(line);
  pump();
  if (bytesWritten >= MAX_BYTES) trimIfNeeded();
}

/** Open app.log for writing (async; it takes lines from the 'ready' event on). */
function openLogStream(): void {
  // Buffered and non-blocking; creates the file/dir owner-only (`mode` applies
  // when sonic-boom creates it, here and on reopen).
  const opened = pino.destination({ dest: logPath, sync: false, mkdir: true, mode: LOG_FILE_MODE });
  // Nothing may call the stream's own flushSync, pino's exit hook included: see
  // `waiting`. What it would write is written by flushFileLogger.
  opened.flushSync = () => { /* see above */ };
  // An 'error' nobody listens to becomes an uncaught exception.
  opened.on('error', (error: unknown) => stopFileLogging(opened, error));
  opened.on('drain', () => {
    if (opened !== stream) return;
    streamBusy = false;
    handedOver = 0;
    if (recovering) {
      recovering = false;
      missingLines = 0;
      sendToWindow('system:disk-full', false);
    }
    pump();
  });
  stream = opened;
  streamBusy = true;
  opened.once('ready', () => {
    if (opened !== stream) return;
    streamBusy = false;
    pump();
  });
}

/**
 * The file cannot be written (a full disk, a folder that went away): turn file
 * logging off, and try again in a minute. The app must not notice: no throw, no
 * wait, and the failed stream is closed, or pino's exit hook would still flush
 * it at quit. The same failure is reported more than once (pino emits it again),
 * so only the first report of the current stream counts.
 */
function stopFileLogging(failed: LogStream, error: unknown): void {
  if (stream !== failed) return;
  stream = null;
  // The line that announces a new attempt is not one of the missing ones.
  missingLines += Math.max(0, handedOver + waiting.length - (recovering ? 1 : 0));
  waiting = [];
  handedOver = 0;
  streamBusy = false;
  recovering = false;
  try { failed.destroy(); } catch { /* it never opened */ }

  if (isDiskFull(error)) sendToWindow('system:disk-full', true);
  // To the terminal only: the file is what failed.
  console.warn(`[file-logger] app.log cannot be written (${failureCause(error)}); trying again in ${RETRY_MS / 1000}s`);
  retryTimer = setTimeout(resumeFileLogging, RETRY_MS);
  retryTimer.unref?.();
}

/** Open a new stream and say in the file how much it is missing. */
function resumeFileLogging(): void {
  retryTimer = null;
  if (stream) return;
  try { bytesWritten = existsSync(logPath) ? statSync(logPath).size : 0; } catch { bytesWritten = 0; }
  waiting = [logLine('WARN', undefined, `[file-logger] app.log could not be written for a while: ${missingLines} line(s) are missing here`)];
  recovering = true;
  openLogStream();
}

/**
 * Write the lines that still wait to disk NOW, synchronously. Needed at shutdown
 * and after a crash; in normal operation the stream takes them by itself. Never
 * waits for a disk that cannot take them.
 */
export function flushFileLogger(): void {
  if (!active || !stream || waiting.length === 0) return;
  try {
    appendFileSync(logPath, waiting.join(''), { mode: LOG_FILE_MODE });
    waiting = [];
  } catch (error) {
    stopFileLogging(stream, error);
  }
}

/**
 * Write one console call to the async pino/sonic-boom stream. Non-blocking:
 * the stream writes in the background, so this never does a synchronous disk
 * write on the event loop (the old appendFileSync did).
 */
function write(method: string, args: unknown[]): void {
  if (!takesLines()) return;
  try {
    const raw = args.map(render).join(' ');
    // Keep a logger line's OWN level (TRACE/DEBUG/…) captured from its prefix;
    // fall back to the console method for raw console.* calls.
    const prefix = LOGGER_PREFIX.exec(raw);
    const level = prefix?.[1] ?? LEVEL_BY_METHOD[method] ?? method.toUpperCase();
    // The name is scrubbed like the text: a backfill's names its database
    // file, and a legacy file name is built from the account's address.
    const name = prefix?.[2] ? scrub(prefix[2]) : undefined;
    const message = scrub(raw.replace(LOGGER_PREFIX, ''));
    enqueue(logLine(level, name, message));
  } catch {
    // ignore
  }
}

/**
 * Write a log line that originated OUTSIDE the main-process console — e.g. the
 * RENDERER, forwarded over IPC — into the SAME app.log stream, redacted and
 * rotated exactly like the tee'd console output. Tagged with its source so
 * renderer lines are greppable and can't be mistaken for main-process ones.
 * Non-blocking (async sonic-boom) and never throws — logging must not crash the
 * app or block the event loop.
 *
 * The record is untrusted (any renderer code can send one), so it can't forge
 * the file's structure: the text is ONE line (core's toOneLine) capped at 8 KB,
 * the level must be one of the logger's levels (anything else is INFO), and the
 * name is one line without brackets, at most 64 characters. Main-process
 * lines (write above) are trusted and keep their multi-line stacks.
 */
export function appendExternalLog(source: string, level: unknown, name: unknown, text: string): void {
  if (!takesLines()) return;
  try {
    const lowered = typeof level === 'string' ? level.toLowerCase() : '';
    const label = isLogLevel(lowered) ? lowered.toUpperCase() : 'INFO';
    // A line of the window's logger brings its own time, level and name. The
    // line written here has a time and a level already, so only its name is kept.
    const own = LOGGER_PREFIX.exec(text);
    const from = name || own?.[2];
    // The name is a component label: one line, none of its own brackets (it
    // sits inside `[...]`), and short — a longer one is dropped, not cut.
    const safeName = typeof from === 'string' && from.length <= MAX_EXTERNAL_NAME
      ? toOneLine(scrub(from.replace(/[[\]]/g, '')))
      : '';
    // Redact the whole record, THEN cut (see MAX_EXTERNAL_TEXT).
    const message = text.length > MAX_EXTERNAL_RECORD
      ? `[record of ${text.length} characters not written: over the ${MAX_EXTERNAL_RECORD / 1024} KB limit]`
      : capLength(toOneLine(scrub(own ? text.slice(own[0].length) : text)), MAX_EXTERNAL_TEXT);
    const tag = safeName ? `[${source}] [${safeName}] ` : `[${source}] `;
    enqueue(logLine(label, undefined, `${tag}${message}`));
  } catch {
    // ignore
  }
}

export interface FileLoggerOptions {
  /**
   * Redact email addresses and account ids from every line. main.ts passes
   * `!isDev`: a release's app.log must not name the user's accounts or
   * correspondents, while the dev log keeps them for debugging. Decided by `isDevBuild()`, not
   * `app.isPackaged`, which misreports in dev (see the header).
   */
  redactAddresses?: boolean;
}

/**
 * Patch the main-process console so every call is also written to app.log.
 * Enabled in dev AND release. Safe to call once at startup.
 */
export function initFileLogger(options: FileLoggerOptions = {}): string | null {
  if (active) return logPath;

  redactAddresses = options.redactAddresses === true;
  home = readHome();
  logPath = appLogPath();
  try { mkdirSync(dirname(logPath), { recursive: true }); } catch { /* dir exists */ }
  bytesWritten = existsSync(logPath) ? statSync(logPath).size : 0;
  restrictLogFileModes();
  openLogStream();
  active = true;
  if (bytesWritten > MAX_BYTES) trimIfNeeded();

  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  for (const method of methods) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      // Skip the TERMINAL write once shutdown starts. In dev, Electron is a child
      // of pnpm/vite; on Ctrl+C those exit and hand the shell its prompt back, but
      // Electron lingers ~1s doing graceful teardown and keeps spraying these logs
      // onto the same terminal AFTER the prompt — which reads as a "stuck" command
      // line. Muting the terminal half here keeps the prompt clean; app.log still
      // records the full shutdown.
      if (!terminalMuted) original(...args);
      write(method, args);
    };
  }

  // Flush any buffered tail on shutdown so the last lines aren't lost.
  try {
    app.on('before-quit', flushFileLogger);
    process.on('exit', flushFileLogger);
  } catch { /* ignore */ }

  // Where the file is, without the absolute path: the home folder names the user.
  console.log(`[file-logger] writing local logs to <userData>/app.log (cap ${MAX_BYTES / (1024 * 1024)} MB)`);
  // Write the first line immediately so app.log proves itself on startup, even
  // if the app ends before the stream has opened the file.
  flushFileLogger();
  return logPath;
}

/**
 * Write one line to app.log NOW, synchronously, from a process that ends
 * before initFileLogger would run: a release refusing to start, or restarting
 * without a debug variable (release-debug-boot.ts). The async destination
 * cannot do this — it opens the file after the process has gone. The same
 * file, mode, line format and redaction as every other line (pass the
 * `redactAddresses` main.ts would). Best-effort: never throws.
 */
export function appendLogLineNow(level: 'INFO' | 'WARN' | 'ERROR', name: string, text: string, options: FileLoggerOptions = {}): void {
  try {
    const path = appLogPath();
    mkdirSync(dirname(path), { recursive: true });
    const rules = { redactAddresses: options.redactAddresses === true, home: readHome() };
    appendFileSync(path, logLine(level, scrubWith(name, rules), toOneLine(scrubWith(text, rules))), { mode: LOG_FILE_MODE });
    // An existing 0644 file keeps its mode on append, as on a rename.
    restrictLogFileModes(path);
  } catch {
    // ignore: the line also went to the terminal
  }
}
