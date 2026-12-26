import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * A conversation's id is the Message-ID it began with, whole: it names the
 * company or the mailbox it came from. A user attaches app.log to a bug report,
 * so a log line has only `messageIdForLog` of it.
 */
const ROOT = resolve(__dirname, '../../../..');
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? sources(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []));
const namesAThread = (line: string) =>
  /\b(?:log|logger)\.\w+\(/.test(line) && [...line.matchAll(/\$\{([^}]*thread(?:Id|Key)s?\b[^}]*)\}/gi)].some(([, code]) => !code.includes('messageIdForLog') && !/\.(?:length|size)\b/.test(code));

describe('log lines about a conversation', () => {
  it('never carry its whole id', () => {
    const files = ['apps/desktop/src', 'apps/desktop/electron', 'packages/core/src', 'packages/storage-node/src'].flatMap((dir) => sources(join(ROOT, dir)));
    expect(files.length).toBeGreaterThan(900);
    expect(files.flatMap((file) => readFileSync(file, 'utf8').split('\n').flatMap((line, i) => (namesAThread(line) ? [`${relative(ROOT, file)}:${i + 1}`] : [])))).toEqual([]);
  });

  // Breaks: the check above finds nothing whatever is written.
  it('would be found', () => {
    expect(["log.info(`x ${threadKeys.join(',')}`)", 'logger.warn(`thread=${email.threadId}`)'].map(namesAThread)).toEqual([true, true]);
    expect(['log.info(`x ${messageIdForLog(threadId)}`)', 'log.info(`${threadKeys.length} keys`)'].map(namesAThread)).toEqual([false, false]);
  });
});
