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
//     appear nowhere — except NAMED, never written, in the release guard
//     (apps/desktop/electron/utils/release-debug-guard.ts), which clears it.
//
// Added after the independent review of the 4.1.2 answer (2026-12), the other
// ways to trust a certificate the system store does not, or to talk below
// TLS 1.2, none of which the three rules above saw:
//   - Electron's own overrides: `setCertificateVerifyProc` (a session's
//     verifier, which can accept anything) and a `'certificate-error'` handler
//     (which can accept a certificate Chromium refused) — nowhere;
//   - Chromium switches that skip verification (`ignore-certificate-errors`,
//     its `-spki-list` form, `allow-insecure-localhost`, `ignore-ssl-errors`)
//     or lower the protocol floor (`ssl-version-min`) — nowhere, except NAMED
//     as an entry of the release guard's refused list (1.5.4), never passed;
//   - extra trust anchors for the whole process (`NODE_EXTRA_CA_CERTS`,
//     `SSL_CERT_FILE` / `SSL_CERT_DIR`, `tls.setDefaultCACertificates`,
//     `addCACert`) — nowhere, the release guard included. (A packaged release
//     ignores an administrator's NODE_EXTRA_CA_CERTS anyway: with the
//     nodeOptions fuse off, Electron drops it before the app's first line —
//     measured, see release-debug-guard.ts.) And a `ca` option (`ca:`, `ca =`)
//     only in tls.ts,
//     where it is the user's approved certificate and nothing else. (The
//     certificate inspection needs none: it verifies nothing by design.);
//   - the TLS version: `minVersion` / `maxVersion` only ever 'TLSv1.2' or
//     'TLSv1.3' as written; `secureProtocol` (which overrides both) and the
//     process-wide `DEFAULT_MIN_VERSION` / `DEFAULT_MAX_VERSION` and
//     `--tls-min-v1.0` / `--tls-min-v1.1` — nowhere.
// Comment lines are not code and are skipped.

const repo = join(__dirname, '../../../../..');
const ROOTS = ['packages/core/src', 'packages/storage-node/src', 'apps/desktop/electron', 'apps/desktop/src', 'apps/desktop/vite'];
const SKIP = new Set(['node_modules', 'dist', 'dist-electron', '__testing__', 'test-support']);
const TLS = 'packages/core/src/utils/tls.ts';
const INSPECTION = 'packages/core/src/utils/certificate-inspection.ts';
/**
 * The release guard (CASA 6.2.1) NAMES `NODE_TLS_REJECT_UNAUTHORIZED` because
 * its job is to clear it: listing that name is allowed there, setting it is
 * not. Changed deliberately (1.5.3 review): it also used to name
 * `NODE_EXTRA_CA_CERTS`, to refuse to start with it; it no longer does, so no
 * product line names it at all (a packaged release never sees that variable:
 * the nodeOptions fuse makes Electron drop it).
 * Changed deliberately (1.5.4, CASA 4.1.2): the release guard now also NAMES
 * the Chromium switches that skip verification, because its job is to refuse
 * a launch that carries one — as keys of RELEASE_REFUSED_SECURITY_SWITCHES and
 * nowhere else in it; passing one is still forbidden there too.
 */
const RELEASE_GUARD = 'apps/desktop/electron/utils/release-debug-guard.ts';
/** A line that writes an environment variable (`process.env.X = …`, `process.env['X'] = …`). */
const ASSIGNS_ENV = /process\.env\s*(?:\.|\[)[^=]*=(?!=)/;
/** Only the release guard may name a variable, and only without writing it. */
const namesOnlyInReleaseGuard = (rel: string, line: string): boolean => rel === RELEASE_GUARD && !ASSIGNS_ENV.test(line);
/**
 * An entry of a switch-to-description list, and nothing else on the line:
 * `  'ignore-certificate-errors': 'Chromium accepts …',`. A call that passes a
 * switch (`appendSwitch('…')`, `args.push('--…')`) never starts this way.
 */
const LIST_ENTRY = /^\s*'[a-z0-9-]+':\s*['"`]/;
/** Only the release guard may name a verification-skipping switch, and only as an entry of its refused list. */
const listsRefusedSwitchInReleaseGuard = (rel: string, line: string): boolean => rel === RELEASE_GUARD && LIST_ENTRY.test(line);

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

/**
 * Sets a `ca` option or names one: `ca:`, `"ca":`, `options.ca =`, `opts['ca'] =`,
 * `const ca =`. Not `cache:`, `local:`, `ca === x`, `ca => x` or a TypeScript
 * optional field (`ca?:`, only in tls.ts's own type).
 */
const SETS_CA = /(?<![\w$])ca['"]?\]?\s*(?::|=(?![=>]))/;

/** A TLS version option, and the value written after it. */
const VERSION_OPTION = /\b(minVersion|maxVersion)['"]?\]?\s*(?::|=(?!=))\s*(.*)$/;
/** The only versions a `minVersion` / `maxVersion` may name. */
const ALLOWED_VERSION = /^['"`]TLSv1\.[23]['"`]/;

interface GuardRule {
  name: string;
  /** Whether this line, in this file, breaks the rule. */
  offends(rel: string, line: string): boolean;
}

/** Every rule the product lines are held to. Each is proven on planted strings below. */
const RULES: readonly GuardRule[] = [
  {
    name: 'rejectUnauthorized is set only by resolveTlsOptions (true) and the certificate inspection (false)',
    offends: (rel, line) => SETS_REJECT.test(line)
      && !((rel === TLS && /rejectUnauthorized: true/.test(line)) || (rel === INSPECTION && /rejectUnauthorized: false/.test(line))),
  },
  {
    name: 'checkServerIdentity appears only in tls.ts',
    offends: (rel, line) => rel !== TLS && line.includes('checkServerIdentity'),
  },
  {
    name: 'NODE_TLS_REJECT_UNAUTHORIZED appears nowhere',
    offends: (rel, line) => line.includes('NODE_TLS_REJECT_UNAUTHORIZED') && !namesOnlyInReleaseGuard(rel, line),
  },
  {
    name: 'no session certificate verifier (setCertificateVerifyProc)',
    offends: (_rel, line) => line.includes('setCertificateVerifyProc'),
  },
  {
    name: "no 'certificate-error' handler",
    offends: (_rel, line) => /(['"`])certificate-error\1/.test(line),
  },
  {
    name: 'no Chromium switch that skips verification or lowers the protocol floor',
    offends: (rel, line) => /ignore-certificate-errors|allow-insecure-localhost|ignore-ssl-errors|ssl-version-min/.test(line)
      && !listsRefusedSwitchInReleaseGuard(rel, line),
  },
  {
    name: 'no process-wide extra trust anchors',
    offends: (_rel, line) => /setDefaultCACertificates|addCACert|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR/.test(line),
  },
  {
    name: 'a ca option only in tls.ts',
    offends: (rel, line) => rel !== TLS && SETS_CA.test(line),
  },
  {
    name: 'minVersion / maxVersion only ever TLSv1.2 or TLSv1.3',
    offends: (_rel, line) => {
      const match = VERSION_OPTION.exec(line);
      return match !== null && !ALLOWED_VERSION.test(match[2]!.trim());
    },
  },
  {
    name: 'no secureProtocol, no process-wide TLS version default, no --tls-min-v1.0/1.1',
    offends: (_rel, line) => /secureProtocol|DEFAULT_MIN_VERSION|DEFAULT_MAX_VERSION|tls-min-v1\.[01]/.test(line),
  },
];

/** The names of the rules `line` (in file `rel`) breaks. */
function offences(rel: string, line: string): string[] {
  if (isComment(line)) return [];
  return RULES.filter((rule) => rule.offends(rel, line)).map((rule) => rule.name);
}

describe('certificate verification is decided in one place', () => {
  const lines = productLines();

  // One test per rule, so a failure names the rule and the offending lines.
  it.each(RULES.map((rule) => [rule.name, rule] as const))('product code keeps the rule: %s', (_name, rule) => {
    const offenders = lines.filter(({ rel, line }) => rule.offends(rel, line)).map(({ rel, line }) => `${rel}: ${line.trim()}`);
    expect(offenders).toEqual([]);
  });

  // Breaks: the guards above silently stop scanning (a moved folder) and pass
  // on nothing — they must see the lines they allow.
  it('actually scans the product files, including the lines it allows', () => {
    expect(lines.some(({ rel, line }) => rel === TLS && /rejectUnauthorized: true/.test(line))).toBe(true);
    expect(lines.some(({ rel, line }) => rel === TLS && line.includes('checkServerIdentity'))).toBe(true);
    expect(lines.some(({ rel, line }) => rel === TLS && SETS_CA.test(line))).toBe(true);
    expect(lines.some(({ rel, line }) => rel === INSPECTION && /rejectUnauthorized: false/.test(line))).toBe(true);
    expect(lines.some(({ rel, line }) => rel === INSPECTION && VERSION_OPTION.test(line))).toBe(true);
    expect(lines.some(({ rel }) => rel.startsWith('apps/desktop/electron/'))).toBe(true);
    expect(lines.some(({ rel }) => rel.startsWith('apps/desktop/src/'))).toBe(true);
  });
});

// Breaks: a rule stops matching the form it forbids (a regex "fixed" into
// matching nothing), or starts flagging ordinary code. Each forbidden form is
// planted in a file other than tls.ts and must be caught by exactly the rule
// named; each look-alike must pass every rule.
describe('the guard recognises every forbidden form', () => {
  const ELSEWHERE = 'apps/desktop/electron/services/some-new-client.ts';

  it.each([
    // rejectUnauthorized, set anywhere but the two allowed lines.
    ['tls: { rejectUnauthorized: false }', 'rejectUnauthorized is set'],
    ['options.rejectUnauthorized = false', 'rejectUnauthorized is set'],
    ["opts['rejectUnauthorized'] = false", 'rejectUnauthorized is set'],
    ['{ "rejectUnauthorized": false }', 'rejectUnauthorized is set'],
    // A second identity check, or verification off for the process.
    ['checkServerIdentity: () => undefined,', 'checkServerIdentity'],
    ["process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';", 'NODE_TLS_REJECT_UNAUTHORIZED'],
    // Electron's verifier and the certificate-error event.
    ['session.defaultSession.setCertificateVerifyProc((_request, callback) => callback(0));', 'setCertificateVerifyProc'],
    ["app.on('certificate-error', (event, _wc, _url, _error, _cert, callback) => { event.preventDefault(); callback(true); });", "'certificate-error'"],
    ['contents.on("certificate-error", allowAnyway);', "'certificate-error'"],
    ['win.webContents.once(`certificate-error`, allowAnyway);', "'certificate-error'"],
    // Chromium switches.
    ["app.commandLine.appendSwitch('ignore-certificate-errors');", 'skips verification'],
    ["app.commandLine.appendSwitch('ignore-certificate-errors-spki-list', pins);", 'skips verification'],
    ["app.commandLine.appendSwitch('allow-insecure-localhost');", 'skips verification'],
    ["args.push('--ignore-ssl-errors');", 'skips verification'],
    ["app.commandLine.appendSwitch('ssl-version-min', 'tls1');", 'skips verification'],
    // Extra trust anchors for the whole process.
    ["process.env.NODE_EXTRA_CA_CERTS = join(dir, 'corp-ca.pem');", 'extra trust anchors'],
    ['env: { ...process.env, SSL_CERT_FILE: bundle },', 'extra trust anchors'],
    ["process.env.SSL_CERT_DIR = '/etc/corp-certs';", 'extra trust anchors'],
    ['tls.setDefaultCACertificates([...tls.getCACertificates(), corpCa]);', 'extra trust anchors'],
    ['context.context.addCACert(pem);', 'extra trust anchors'],
    // A ca option outside tls.ts.
    ['tls.connect({ host, port, ca: [corpCa] });', 'a ca option only in tls.ts'],
    ['options.ca = readFileSync(caPath);', 'a ca option only in tls.ts'],
    ["opts['ca'] = pem;", 'a ca option only in tls.ts'],
    ['{ "ca": pem }', 'a ca option only in tls.ts'],
    ['const ca = [pem];', 'a ca option only in tls.ts'],
    // Below TLS 1.2.
    ["minVersion: 'TLSv1',", 'minVersion / maxVersion'],
    ["minVersion: 'TLSv1.1',", 'minVersion / maxVersion'],
    ["options.minVersion = 'TLSv1';", 'minVersion / maxVersion'],
    ["maxVersion: 'TLSv1.1',", 'minVersion / maxVersion'],
    ['minVersion: config.tlsFloor,', 'minVersion / maxVersion'],
    ["secureProtocol: 'TLSv1_method',", 'secureProtocol'],
    ["tls.DEFAULT_MIN_VERSION = 'TLSv1';", 'secureProtocol'],
    ["tls.DEFAULT_MAX_VERSION = 'TLSv1.1';", 'secureProtocol'],
    ["execArgv: ['--tls-min-v1.0'],", 'secureProtocol'],
    ["NODE_OPTIONS: '--tls-min-v1.1',", 'secureProtocol'],
  ])('catches %s', (line, rule) => {
    const caught = offences(ELSEWHERE, line);
    expect(caught.some((name) => name.includes(rule)), `${line} → ${JSON.stringify(caught)}`).toBe(true);
  });

  it.each([
    // Reading, not setting.
    'if (socket.rejectUnauthorized === false) return;',
    // The allowed TLS versions, and lines that merely look similar.
    "minVersion: 'TLSv1.2',",
    'minVersion: "TLSv1.3",',
    "maxVersion: 'TLSv1.3',",
    'const minVersionLabel = describe(version);',
    // Words that contain `ca` but set no ca option.
    'cache: new Map(),',
    'const local = 1; local: while (x) break local;',
    'if (ca === undefined) return;',
    'items.map((ca) => ca.subject);',
    'const ica = 1; const cap = 2; caret: true,',
    "case 'certificate': return;",
    // An error the app reports, and the inspection's own verdict.
    "const code = 'ERR_TLS_CERT_ALTNAME_INVALID';",
    "systemError: socket.authorized ? null : String(socket.authorizationError ?? 'UNTRUSTED'),",
  ])('lets %s through', (line) => {
    expect(offences(ELSEWHERE, line)).toEqual([]);
  });

  // The two allowed places stay allowed, and only for what they may set.
  it('allows only what tls.ts and the inspection may set', () => {
    expect(offences(TLS, '    rejectUnauthorized: true,')).toEqual([]);
    expect(offences(TLS, '    ca: [pin.pem],')).toEqual([]);
    expect(offences(TLS, '    checkServerIdentity: pinnedServerIdentityCheck(pin.sha256),')).toEqual([]);
    expect(offences(INSPECTION, '        rejectUnauthorized: false,')).toEqual([]);
    expect(offences(TLS, '    rejectUnauthorized: false,')).not.toEqual([]);
    expect(offences(INSPECTION, '        ca: [corpCa],')).not.toEqual([]);
    expect(offences(INSPECTION, '        checkServerIdentity: () => undefined,')).not.toEqual([]);
    expect(offences(TLS, "    minVersion: 'TLSv1',")).not.toEqual([]);
  });

  // Breaks: the release guard, which exists to clear NODE_TLS_REJECT_UNAUTHORIZED,
  // could not name it — or could WRITE it.
  it('lets only the release guard name NODE_TLS_REJECT_UNAUTHORIZED, never set it', () => {
    expect(offences(RELEASE_GUARD, "  NODE_TLS_REJECT_UNAUTHORIZED: \"'0' turns off certificate checks\",")).toEqual([]);
    expect(offences(RELEASE_GUARD, "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';")).not.toEqual([]);
    expect(offences(RELEASE_GUARD, 'tls.setDefaultCACertificates(extra);')).not.toEqual([]);
    expect(offences(ELSEWHERE, "  NODE_TLS_REJECT_UNAUTHORIZED: 'listed',")).not.toEqual([]);
  });

  // Changed deliberately (1.5.3 review): the release guard used to be allowed
  // to name NODE_EXTRA_CA_CERTS, to refuse it; the exception is gone (a
  // packaged release never has the variable: the nodeOptions fuse makes
  // Electron drop it). Breaks: product code — the release guard included —
  // reads, lists or sets an extra trust anchor of its own again.
  it('lets no file name the extra-trust-anchor variables, the release guard included', () => {
    expect(offences(RELEASE_GUARD, "  NODE_EXTRA_CA_CERTS: 'a CA every connection then trusts',")).not.toEqual([]);
    expect(offences(RELEASE_GUARD, "  if (variables.includes('NODE_EXTRA_CA_CERTS')) {")).not.toEqual([]);
    expect(offences(RELEASE_GUARD, "process.env['NODE_EXTRA_CA_CERTS'] = caPath;")).not.toEqual([]);
    expect(offences(RELEASE_GUARD, "const bundle = process.env.SSL_CERT_FILE;")).not.toEqual([]);
  });

  // THE 1.5.4 exception (CASA 4.1.2): the release guard refuses a launch with
  // --ignore-certificate-errors and its kin, so it must be able to list them.
  // Breaks: the guard cannot name the switches it refuses — or the exception
  // grows into a way to PASS one, from the guard or from any other file.
  it('lets only the release guard list a verification-skipping switch, and only as a list entry', () => {
    for (const line of [
      "  'ignore-certificate-errors': 'Chromium accepts any certificate',",
      "  'ignore-certificate-errors-spki-list': \"Chromium accepts any certificate whose key is listed\",",
      "  'allow-insecure-localhost': 'a window accepts any certificate from this computer',",
    ]) {
      expect(offences(RELEASE_GUARD, line)).toEqual([]);
      expect(offences(ELSEWHERE, line)).not.toEqual([]);
    }
    for (const line of [
      "app.commandLine.appendSwitch('ignore-certificate-errors');",
      "  app.commandLine.appendSwitch('allow-insecure-localhost'); // 'x': 'y'",
      "args.push('--ignore-certificate-errors');",
      "const refused = ['ignore-certificate-errors'];",
      "  ignoreCertificateErrors: 'ignore-certificate-errors',",
    ]) {
      expect(offences(RELEASE_GUARD, line), line).not.toEqual([]);
    }
  });

  // Breaks: the exception names a file that moved, and the guard's real list
  // entries start failing the scan — or the scan stops looking at that file.
  it('sees the release guard list the certificate switches it refuses', () => {
    const guardLines = productLines().filter(({ rel }) => rel === RELEASE_GUARD).map(({ line }) => line);
    expect(guardLines.some((line) => line.includes("'ignore-certificate-errors':"))).toBe(true);
    expect(guardLines.some((line) => line.includes("'allow-insecure-localhost':"))).toBe(true);
  });

  // A comment that names a forbidden form (as this file's header does) is not code.
  it('skips comment lines', () => {
    for (const line of [' * rejectUnauthorized: false in a comment', "// app.commandLine.appendSwitch('ignore-certificate-errors')", '/* NODE_EXTRA_CA_CERTS */']) {
      expect(isComment(line)).toBe(true);
      expect(offences(ELSEWHERE, line)).toEqual([]);
    }
  });
});
