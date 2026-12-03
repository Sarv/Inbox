import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

// CASA 4.1.2: "Connections to and from the server shall use trusted TLS
// certificates." What breaks if this fails: someone turns certificate checks
// off (or replaces them) in product code again — the copy-paste that once
// spread an unverified default across the SMTP client, the IPC handlers and the
// account forms, and later came back as the "allow self-signed" switch.
//
// In product code:
//   - `rejectUnauthorized` may be SET (`:` or `=`) in exactly two files:
//     packages/core/src/utils/tls.ts (resolveTlsOptions, only ever `true`) and
//     packages/core/src/utils/certificate-inspection.ts (`false`: the one socket
//     that fetches an untrusted certificate to SHOW the user and carries no
//     credential — see that file and the integration test);
//   - `checkServerIdentity` may appear only in tls.ts (the exact-pin check);
//   - `NODE_TLS_REJECT_UNAUTHORIZED` (which turns checks off process-wide) may
//     appear nowhere.
// Comment lines are not code and are skipped.

const repo = join(__dirname, '../../../../..');
const ROOTS = ['packages/core/src', 'packages/storage-node/src', 'apps/desktop/electron', 'apps/desktop/src', 'apps/desktop/vite'];
const SKIP = new Set(['node_modules', 'dist', 'dist-electron', '__testing__', 'test-support']);
const TLS = 'packages/core/src/utils/tls.ts';
const INSPECTION = 'packages/core/src/utils/certificate-inspection.ts';

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(name)) out.push(path);
  }
  return out;
}

const isComment = (line: string): boolean => {
  const t = line.trim();
  return t.startsWith('*') || t.startsWith('//') || t.startsWith('/*');
};

/** Every non-comment product line, by repo-relative path. */
function productLines(): Array<{ rel: string; line: string }> {
  const out: Array<{ rel: string; line: string }> = [];
  for (const root of ROOTS) {
    for (const file of sourceFiles(join(repo, root))) {
      const rel = relative(repo, file).split(sep).join('/');
      for (const line of readFileSync(file, 'utf8').split('\n')) if (!isComment(line)) out.push({ rel, line });
    }
  }
  return out;
}

/** Sets the option: `rejectUnauthorized:`, `rejectUnauthorized =`, `'rejectUnauthorized':`, `["rejectUnauthorized"] =`. */
const SETS_REJECT = /rejectUnauthorized['"]?\]?\s*(?::|=(?!=))/;

describe('certificate verification is decided in one place', () => {
  const lines = productLines();

  it('lets only resolveTlsOptions (true) and the certificate inspection (false) set rejectUnauthorized', () => {
    const offenders = lines
      .filter(({ line }) => SETS_REJECT.test(line))
      .filter(({ rel, line }) => !((rel === TLS && /rejectUnauthorized: true/.test(line)) || (rel === INSPECTION && /rejectUnauthorized: false/.test(line))))
      .map(({ rel, line }) => `${rel}: ${line.trim()}`);
    expect(offenders).toEqual([]);
  });

  // Breaks: a second identity check is installed somewhere that accepts more
  // than the pin (or skips the hostname check for every certificate).
  it('lets only tls.ts touch checkServerIdentity', () => {
    const offenders = lines.filter(({ rel, line }) => rel !== TLS && line.includes('checkServerIdentity')).map(({ rel, line }) => `${rel}: ${line.trim()}`);
    expect(offenders).toEqual([]);
  });

  // Breaks: certificate checks are switched off for the whole process.
  it('never mentions NODE_TLS_REJECT_UNAUTHORIZED', () => {
    const offenders = lines.filter(({ line }) => line.includes('NODE_TLS_REJECT_UNAUTHORIZED')).map(({ rel, line }) => `${rel}: ${line.trim()}`);
    expect(offenders).toEqual([]);
  });

  // Breaks: the guards above silently stop scanning (a moved folder) and pass
  // on nothing, or the patterns stop matching the forms they forbid.
  it('actually scans the product files and recognises every forbidden form', () => {
    expect(lines.some(({ rel, line }) => rel === TLS && /rejectUnauthorized: true/.test(line))).toBe(true);
    expect(lines.some(({ rel, line }) => rel === TLS && line.includes('checkServerIdentity'))).toBe(true);
    expect(lines.some(({ rel, line }) => rel === INSPECTION && /rejectUnauthorized: false/.test(line))).toBe(true);
    expect(lines.some(({ rel }) => rel.startsWith('apps/desktop/electron/'))).toBe(true);
    for (const form of ['tls: { rejectUnauthorized: false }', 'options.rejectUnauthorized = false', "opts['rejectUnauthorized'] = false", '{ "rejectUnauthorized": false }']) {
      expect(SETS_REJECT.test(form)).toBe(true);
    }
    expect(SETS_REJECT.test('if (socket.rejectUnauthorized === false)')).toBe(false);
    expect(isComment(' * rejectUnauthorized: false in a comment')).toBe(true);
  });
});
