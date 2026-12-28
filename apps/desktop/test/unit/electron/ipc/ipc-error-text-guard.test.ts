import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

// CASA 6.2.1 ("verbose error output off in production"). An IPC handler's
// answer goes to the app window, which may show it. A caught error's message
// is not ours to send: ImapFlow and nodemailer quote the server's reply,
// Node's file errors the path, a resolver the host, SQLite the table. Since
// 1.5.4 a failure answers with `ipcFailure(context, error, fallback)` /
// `publicErrorMessage(error, fallback)` (electron/utils/ipc-failure.ts): a
// UserFacingError's own sentence, a fixed sentence for a recognised failure,
// or the handler's fixed fallback.
//
// What breaks if this fails: a handler file sends a caught error's text to
// the window again — in an answer, a thrown Error built from it, or a
// `webContents.send` — and the CASA answer ("no handler returns an error's
// message") stops being true.
//
// What it reads: every .ts file under apps/desktop/electron/ipc, the one
// service that registers handlers itself (unified-pipeline-service.ts) and the
// other EXTRA_FILES, whole
// (a helper or a stored "last error" reaches the window just the same).
// Comments and logger calls are skipped (what a log line may say is the
// logging rules' business: errorDiagnostic, never the message). Then a line
// offends when it reads an error-named variable's `.message`, stringifies or
// interpolates it, or calls a core helper that returns error text.
//
// PENDING_FILES lists the files not converted yet. It only shrinks: a file
// not on it must be clean, and a file on it must still offend (so a
// converted file has to come off — the list cannot go stale). To convert a
// file, follow the HOW-TO the conversion was planned with: replace each
// offending answer with ipcFailure / ipcFailureAnswer (or a UserFacingError
// for a sentence our code wrote), update its tests, then delete its line here.

const repo = join(__dirname, '../../../../../..');
const IPC_DIR = 'apps/desktop/electron/ipc';
// Since 1.5.5 also the services (and the window's own AI client) whose notes,
// reasons and events reach the window without a handler of their own: the
// Security page's lookups, the sign-in reason, the AI log line, the AI answer
// and what an extension's host call is told.
const EXTRA_FILES = [
  'apps/desktop/electron/services/unified-pipeline-service.ts',
  'apps/desktop/electron/services/spam-reputation-service.ts',
  'apps/desktop/electron/services/reputation-service.ts',
  'apps/desktop/electron/services/sender-identity-service.ts',
  'apps/desktop/electron/services/domain-identity-store.ts',
  'apps/desktop/electron/services/oauth-refresh-scheduler.ts',
  'apps/desktop/electron/services/reauth-registry.ts',
  'apps/desktop/electron/services/ai-categorization-service.ts',
  'apps/desktop/electron/services/ai-provider-proxy.ts',
  'apps/desktop/electron/services/extension-ai-backend.ts',
  'apps/desktop/electron/services/extension-network-backend.ts',
  'apps/desktop/src/services/ai-service.ts',
  'apps/desktop/src/App.tsx',
  'packages/core/src/imap/reputation-stage.ts',
  'packages/core/src/extensions/runtime/extension-bridge.ts',
];

/** Handler files not converted yet. Remove a file's line when it is clean; never add one. */
const PENDING_FILES: readonly string[] = [
];

/**
 * A line that offends but provably sends nothing to the window (it reads a
 * message to classify, say, and the answer is a fixed sentence). Each entry
 * must match exactly one offending line and say why; prefer rewriting the
 * line (a classifier, a code) to adding one.
 */
const ALLOWED: ReadonlyArray<{ file: string; line: string; why: string }> = [
  {
    file: 'apps/desktop/electron/services/sender-identity-service.ts', line: 'reason = (e as Error)?.message ?? String(e);',
    why: 'the startup check of the certificate library: its reason goes to one log line and nowhere else',
  },
  {
    file: 'apps/desktop/electron/services/ai-categorization-service.ts', line: '`(${(refreshErr as Error)?.message || refreshErr})`,',
    why: 'the thrown error is only classified: the window gets classifyAIError\'s sentence, the log an errorDiagnostic',
  },
  {
    file: 'apps/desktop/src/services/ai-service.ts', line: 'catch (error) { return { success: false, message: (error as Error).message }; }',
    why: 'providerBaseUrl throws only checkAIEndpoint\'s own fixed sentence about the address the user typed',
  },
  {
    file: 'packages/core/src/extensions/runtime/extension-bridge.ts', line: 'if (isUserFacingError(error)) message = error.message;',
    why: 'only a UserFacingError\'s own sentence, worded by the app; anything else gets the fixed sentence',
  },
  {
    file: 'apps/desktop/src/App.tsx', line: 'error: (error as Error).message,',
    why: 'makeAICompletion\'s failure for an extension: ai-service.ts words every known one itself, and ai-provider-fetch.test.ts holds it to that',
  },
];

// ---------------------------------------------------------------------------
// The scanner
// ---------------------------------------------------------------------------

/**
 * `src` with every comment, string literal's contents and template literal's
 * text replaced by spaces — only code is left to match, the code inside a
 * template's `${ … }` included. Quotes and line breaks are kept, so line
 * numbers still match the file.
 */
function codeOnly(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  // 'T' = inside a template literal's text; 'E' = inside one of its `${ … }`.
  const stack: Array<'T' | 'E'> = [];
  const braces: number[] = [];
  while (i < n) {
    const c = src[i]!;
    const two = src.slice(i, i + 2);
    if (stack[stack.length - 1] === 'T') {
      if (c === '\\') { out += blank(two); i += 2; continue; }
      if (c === '`') { stack.pop(); out += c; i++; continue; }
      if (two === '${') { stack.push('E'); braces.push(0); out += two; i += 2; continue; }
      out += blank(c); i++; continue;
    }
    if (two === '//') {
      let end = src.indexOf('\n', i);
      if (end === -1) end = n;
      out += blank(src.slice(i, end)); i = end; continue;
    }
    if (two === '/*') {
      let end = src.indexOf('*/', i + 2);
      end = end === -1 ? n : end + 2;
      out += blank(src.slice(i, end)); i = end; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') { if (src[j] === '\\') j++; j++; }
      out += c + blank(src.slice(i + 1, j)) + (src[j] ?? ''); i = j + 1; continue;
    }
    if (c === '`') { stack.push('T'); out += c; i++; continue; }
    if (stack[stack.length - 1] === 'E') {
      if (c === '{') braces[braces.length - 1]!++;
      else if (c === '}') {
        if (braces[braces.length - 1] === 0) { stack.pop(); braces.pop(); out += c; i++; continue; }
        braces[braces.length - 1]!--;
      }
    }
    out += c; i++;
  }
  return out;
}

/** Spaces for every character but a line break. */
const blank = (text: string): string => text.replace(/[^\n]/g, ' ');

/** The index of the `)` closing the `(` at `open` in {@link codeOnly} output (literals are blank); -1 if none. */
function closingParen(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/** A logger call: `logger.warn(`, `log.error(`, `console.log(`, `syncLog.info(`, `draftLog(`. */
const LOG_CALL = /\b(?:[\w$]*(?:[Ll]og|[Ll]ogger)|console)\s*\.\s*(?:debug|info|warn|error|trace|log)\s*\(|\b[a-z][\w$]*Log\s*\(/g;

/** `code` with every logger call's text replaced by spaces (line numbers kept). */
function blankLogCalls(code: string): string {
  let out = code;
  LOG_CALL.lastIndex = 0;
  for (let match = LOG_CALL.exec(out); match; match = LOG_CALL.exec(out)) {
    const close = closingParen(out, match.index + match[0].length - 1);
    if (close === -1) continue;
    out = out.slice(0, match.index) + blank(out.slice(match.index, close + 1)) + out.slice(close + 1);
    LOG_CALL.lastIndex = match.index + 1;
  }
  return out;
}

/** The names a caught error goes by here: `error`, `err`, `e`, `cause`, `refreshErr`, `connectError`, … */
const ERROR_NAME = String.raw`(?:error|err|e|ex|exc|cause|caught|failure|problem|reason|[a-z][\w$]*(?:Error|Err))`;

interface Rule { name: string; pattern: RegExp }

/** What a line may not do with a caught error. Each is proven on planted lines below. */
const RULES: readonly Rule[] = [
  // error.message, error?.message, (error as Error).message, (err as any)?.message
  { name: "reads a caught error's message", pattern: new RegExp(String.raw`\b${ERROR_NAME}\s*(?:as\s+[^)]+)?\)?\s*\??\.\s*message\b`) },
  { name: 'stringifies a caught error', pattern: new RegExp(String.raw`\bString\(\s*${ERROR_NAME}\s*\)`) },
  { name: 'interpolates a caught error', pattern: new RegExp(String.raw`\$\{\s*${ERROR_NAME}\s*\}`) },
  { name: 'calls toString() on a caught error', pattern: new RegExp(String.raw`\b${ERROR_NAME}\s*\??\.\s*toString\s*\(`) },
  // Core helpers whose result IS the error's text.
  { name: 'uses a helper that returns error text', pattern: /\b(?:describeNetworkError|extractOpFailureDetail)\s*\(/ },
];

interface Offence { line: number; rule: string; text: string }

/** Every offending line of one file's source. */
function offences(src: string): Offence[] {
  const original = src.split('\n');
  const found: Offence[] = [];
  blankLogCalls(codeOnly(src)).split('\n').forEach((line, index) => {
    for (const rule of RULES) {
      if (rule.pattern.test(line)) found.push({ line: index + 1, rule: rule.name, text: original[index]!.trim() });
    }
  });
  return found;
}

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...tsFiles(path));
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

const toRel = (path: string): string => relative(repo, path).split(sep).join('/');

/** Each scanned file's offences, after the ALLOWED lines are taken out. */
function scanAll(): Map<string, Offence[]> {
  const files = [...tsFiles(join(repo, IPC_DIR)).map(toRel), ...EXTRA_FILES];
  const result = new Map<string, Offence[]>();
  for (const rel of files) {
    const found = offences(readFileSync(join(repo, rel), 'utf8'));
    const allowed = ALLOWED.filter((entry) => entry.file === rel);
    result.set(rel, found.filter((o) => !allowed.some((entry) => o.text.includes(entry.line))));
  }
  return result;
}

const describeOffences = (rel: string, list: Offence[]): string[] => list.map((o) => `${rel}:${o.line} [${o.rule}] ${o.text}`);

// ---------------------------------------------------------------------------

describe('IPC handlers never send a caught error\'s text to the window', () => {
  const scanned = scanAll();

  it('no converted handler file sends error text', () => {
    const offenders = [...scanned]
      .filter(([rel]) => !PENDING_FILES.includes(rel))
      .flatMap(([rel, list]) => describeOffences(rel, list));
    expect(offenders).toEqual([]);
  });

  // The list cannot go stale: a file converted (or deleted) must come off it.
  it('every PENDING_FILES entry still has something to convert', () => {
    const stale = PENDING_FILES.filter((rel) => !existsSync(join(repo, rel)) || (scanned.get(rel) ?? []).length === 0);
    expect(stale, 'converted (or gone): delete these lines from PENDING_FILES').toEqual([]);
  });

  it('PENDING_FILES names only scanned files, once each', () => {
    expect(PENDING_FILES.filter((rel) => !scanned.has(rel))).toEqual([]);
    expect(new Set(PENDING_FILES).size).toBe(PENDING_FILES.length);
  });

  // An exemption must still match its line and give a reason.
  it('every ALLOWED entry matches exactly one offending line and says why', () => {
    for (const entry of ALLOWED) {
      const hits = offences(readFileSync(join(repo, entry.file), 'utf8')).filter((o) => o.text.includes(entry.line));
      expect(new Set(hits.map((o) => o.line)).size, `${entry.file}: ${entry.line}`).toBe(1);
      expect(entry.why.trim().length, `${entry.file}: a reason`).toBeGreaterThanOrEqual(20);
    }
  });

  // Breaks: the guard silently stops reading (a moved folder) and passes on nothing.
  it('actually scans the handler files, the converted reference included', () => {
    expect(scanned.size).toBeGreaterThan(30);
    expect(scanned.has('apps/desktop/electron/ipc/filter-handlers.ts')).toBe(true);
    expect(scanned.has('apps/desktop/electron/services/unified-pipeline-service.ts')).toBe(true);
    expect(readFileSync(join(repo, 'apps/desktop/electron/ipc/filter-handlers.ts'), 'utf8')).toContain('ipcFailure(');
  });
});

// Breaks: a rule stops matching the form it forbids (a regex "fixed" into
// matching nothing), or starts flagging the converted shape.
describe('the guard recognises every form', () => {
  const offends = (line: string): string[] => offences(line).map((o) => o.rule);

  it.each([
    ['return { success: false, error: (error as Error).message };', "reads a caught error's message"],
    ['return { success: false, error: error.message };', "reads a caught error's message"],
    ['return { success: false, error: (error as Error)?.message ?? String(error) };', "reads a caught error's message"],
    ["return { success: false, error: error instanceof Error ? error.message : 'Failed' };", "reads a caught error's message"],
    ['results.push({ accountId, error: e?.message || String(e) });', "reads a caught error's message"],
    ['const fail = (error: unknown) => ({ success: false as const, error: (error as Error)?.message });', "reads a caught error's message"],
    ['oauthFailure = (tokenErr as Error).message;', "reads a caught error's message"],
    ["win.webContents.send('imap:security-error', error.message, code);", "reads a caught error's message"],
    ['lastAIErrorReason = error.message;', "reads a caught error's message"],
    ['throw new Error(`Could not read the account list: ${(error as Error)?.message}`);', "reads a caught error's message"],
    ['return { success: false, error: String(err) };', 'stringifies a caught error'],
    ['return { success: false, error: `Failed: ${error}` };', 'interpolates a caught error'],
    ['return { success: false, error: err.toString() };', 'calls toString() on a caught error'],
    ['return { success: false, error: describeNetworkError(error) };', 'uses a helper that returns error text'],
    ['const detail = extractOpFailureDetail(error);', 'uses a helper that returns error text'],
  ])('catches %s', (line, rule) => {
    expect(offends(line)).toContain(rule);
  });

  it.each([
    // The converted shapes.
    "return ipcFailure('filters:list', error, 'Could not load your filters.');",
    "return ipcFailureAnswer(error, 'A sync is already running.', { alreadyRunning: true });",
    "throw new UserFacingError('Type the exact confirmation.');",
    "return { success: false, error: publicErrorMessage(error, 'Could not save the filter.') };",
    // Logging the error the allowed way, on one line or several.
    "logger.error('AI getByCategory error:', errorDiagnostic(error));",
    "logger.warn(\n  'Ensure connection error:',\n  { message: (error as Error).message },\n);",
    "syncLog.info(`failed ${String(error)}`);",
    "console.error('Sync failed:', error.message);",
    // Branching on what the failure was, not what it says.
    'if (isAuthError(error)) return authAnswer;',
    'const { code } = errorDiagnostic(error);',
    // A message that is not an error's.
    'return { success: true, message: result.message };',
    "const label = 'error.message';",
  ])('lets %s through', (line) => {
    expect(offends(line)).toEqual([]);
  });

  it('skips comments, keeps the line numbers', () => {
    const src = "// return { error: error.message }\n/* String(error) */\nconst ok = 1;\nreturn { error: err.message };";
    expect(offences(src)).toEqual([{ line: 4, rule: "reads a caught error's message", text: 'return { error: err.message };' }]);
  });

  it('skips string and template text but reads the code inside ${ … }', () => {
    expect(offends('const text = `error.message is ${count}`;')).toEqual([]);
    expect(offends('const text = `failed: ${(error as Error).message}`;')).toContain("reads a caught error's message");
    expect(offends("const text = 'String(error) and ${error}';")).toEqual([]);
    expect(offends('const nested = `a ${`b ${err.message}`}`;')).toContain("reads a caught error's message");
  });
});
