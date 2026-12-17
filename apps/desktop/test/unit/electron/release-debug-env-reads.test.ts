import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  isClearedInRelease,
  LOG_LEVEL_ENV,
  RELEASE_RELAUNCH_ENV,
} from '../../../electron/utils/release-debug-guard';

/**
 * Every debug switch the main process reads from the environment is one a
 * release build turns off (CASA 6.2.1) — a source guard, because "no debug
 * variable reaches its reader in a release" is a property of the whole tree.
 *
 * What breaks if this file fails: someone added a debug or log-level variable
 * (`process.env.SARV_TRACE_X`, `process.env['DEBUG_SYNC']`) that a shipped app
 * honours, because release-debug-boot.ts does not clear it. Name it
 * `SARV_DEBUG_<what>` (cleared by prefix), or add it to the lists in
 * electron/utils/release-debug-guard.ts with the reason.
 */

const REPO = join(__dirname, '../../../../..');
/** The code that runs in the main process and its workers: the app's own, and the packages it bundles. */
const ROOTS = ['apps/desktop/electron', 'packages/core/src', 'packages/storage-node/src'];

/** A name that reads as a debug, trace, profiling or log-level switch. */
const DEBUG_NAME = /DEBUG|TRACE|VERBOSE|PROFIL|LOG_?LEVEL|LOGGING/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return ['node_modules', 'dist', '__testing__'].includes(entry.name) ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts|cts|mjs|js)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

/** The file with comments removed, so prose about a variable cannot match. */
function code(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n');
}

/**
 * Every environment name a piece of code reads, plus every string literal
 * shaped like a variable name (so `const NAME = 'X'; process.env[NAME]` counts).
 */
function environmentNames(source: string): string[] {
  const text = code(source);
  const names = new Set<string>();
  const reads = /process\.env(?:\?\.|\.)([A-Za-z_][A-Za-z0-9_]*)|process\.env(?:\?\.)?\[\s*['"`]([A-Za-z_][A-Za-z0-9_]*)['"`]\s*\]/g;
  for (const match of text.matchAll(reads)) names.add(match[1] ?? match[2]);
  for (const match of text.matchAll(/['"`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)['"`]/g)) names.add(match[1]);
  return [...names];
}

/** Whether a release build turns this variable off before any reader sees it. */
function releaseControls(name: string): boolean {
  return isClearedInRelease(name) || name === LOG_LEVEL_ENV || Object.prototype.hasOwnProperty.call(RELEASE_RELAUNCH_ENV, name);
}

/**
 * Debug switches read while a module LOADS (a top-level `const X =
 * process.env…`, or a top-level call to a reader such as
 * `extensionDebugEnabled()`). Core loads before release-debug-boot.ts runs
 * (the boot imports its logger), and the bundler puts shared modules in a
 * chunk main.js requires before its first line — so a read at load can come
 * before the release clears the variable. Read on first use instead.
 */
function moduleLevelDebugReads(source: string): string[] {
  return code(source)
    .split('\n')
    .filter((line) => /^(?:export\s+)?(?:const|let|var)\b/.test(line))
    .flatMap((line) => [
      ...(line.includes('process.env') ? environmentNames(line).filter(isClearedInRelease) : []),
      ...(/\bextensionDebugEnabled\(\)/.test(line) ? ['extensionDebugEnabled()'] : []),
    ]);
}

const files = ROOTS.flatMap((root) => sourceFiles(join(REPO, root)));
const rel = (file: string) => relative(REPO, file).split(sep).join('/');

describe('debug variables in the main process', () => {
  // THE guard: every debug-looking variable the code reads is restarted without,
  // cleared or capped by a release.
  it('are all turned off by a release build', () => {
    const unguarded = files.flatMap((file) =>
      environmentNames(readFileSync(file, 'utf8'))
        .filter((name) => DEBUG_NAME.test(name) && !releaseControls(name))
        .map((name) => `${rel(file)}: ${name}`),
    );
    expect(unguarded).toEqual([]);
  });

  // Breaks: a module reads a debug switch while it loads, which can happen
  // before the boot clears it (core always loads first; a desktop module may
  // land in a shared chunk that main.js requires first), so a release honours it.
  it('are never read while a module loads', () => {
    const early = files.flatMap((file) => moduleLevelDebugReads(readFileSync(file, 'utf8')).map((name) => `${rel(file)}: ${name}`));
    expect(early).toEqual([]);
  });

  // Breaks: the guard silently stops seeing the tree (a moved folder) or the
  // readers it exists for, and passes because it read nothing.
  it('actually reads the sources and finds the known readers', () => {
    const found = new Map(files.map((file) => [rel(file), environmentNames(readFileSync(file, 'utf8'))]));
    expect(found.get('packages/core/src/extensions/runtime/log-budget.ts')).toContain('SARV_DEBUG_EXTENSIONS');
    expect(found.get('packages/core/src/imap/imapflow-client.ts')).toContain('SARV_DEBUG_KEYWORDS');
    expect(found.get('apps/desktop/electron/services/sender-identity-fetch.ts')).toContain('SARV_DEBUG_SENDER_IDENTITY');
    expect(found.get('apps/desktop/electron/main.ts')).toEqual(expect.arrayContaining(['SARV_PROFILE', 'SARV_LOG_LEVEL']));
    expect(files.length).toBeGreaterThan(300);
  });

  // Breaks: the scanner misses a read written another way, and the guard
  // above passes over it.
  it('sees every way a read is written', () => {
    expect(environmentNames("const a = process.env.SARV_TRACE_SYNC === '1';")).toContain('SARV_TRACE_SYNC');
    expect(environmentNames("if (process.env['DEBUG_PIPELINE']) {}")).toContain('DEBUG_PIPELINE');
    expect(environmentNames('process.env?.["VERBOSE_IMAP"]')).toContain('VERBOSE_IMAP');
    expect(environmentNames("const NAME = 'SARV_PROFILE_HEAP'; process.env[NAME];")).toContain('SARV_PROFILE_HEAP');
    expect(environmentNames('// process.env.SARV_DEBUG_COMMENT')).toEqual([]);
    expect(['SARV_TRACE_SYNC', 'DEBUG_PIPELINE', 'VERBOSE_IMAP', 'SARV_PROFILE_HEAP'].filter(releaseControls)).toEqual([]);
    expect(moduleLevelDebugReads("const X = process.env.SARV_DEBUG_NEW === '1';\nfunction f() {\n  return process.env.SARV_DEBUG_LATE;\n}")).toEqual(['SARV_DEBUG_NEW']);
    expect(moduleLevelDebugReads('export const ON = extensionDebugEnabled();')).toEqual(['extensionDebugEnabled()']);
  });
});
