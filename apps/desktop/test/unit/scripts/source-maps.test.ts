import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { heavyTestTimeout } from '../../../../../packages/core/src/test-support/heavy-test-timeout';
import { hasInlineSourceMap, isSourceMapFile, shippedSourceMaps } from '../../../../../scripts/lib/source-maps.mjs';

/**
 * A release never ships a source map (CASA 6.2.1: no debug material in
 * production). Three layers: the build writes renderer maps only for the
 * Sentry upload (which deletes them), the release workflow reads every packed
 * app and fails on any map, and the finder it uses is tested here.
 *
 * What breaks if this goes red: the app's readable source (comments, internal
 * names, the whole tree) ships inside app.asar again — as it did whenever a
 * build ran without a Sentry token — and nothing fails.
 */

describe('shippedSourceMaps', () => {
  const none = { archiveFiles: [], readArchive: () => '', resourceFiles: [], readResource: () => '' };

  // THE case: a renderer chunk's map left in dist/ by a build with no upload.
  it('finds a .map inside app.asar', () => {
    const found = shippedSourceMaps({ ...none, archiveFiles: ['dist/index.html', 'dist/assets/index-abc.js', 'dist/assets/index-abc.js.map'], readArchive: () => 'code();' });
    expect(found).toEqual(['app.asar/dist/assets/index-abc.js.map']);
  });

  // Breaks: a map beside the archive (app.asar.unpacked, an extra resource)
  // ships unseen.
  it('finds a .map beside app.asar', () => {
    expect(shippedSourceMaps({ ...none, resourceFiles: ['app.asar.unpacked/dist-electron/db-compact.worker.js.map', 'default-extensions/x/dist/index.js'], readResource: () => 'run();\n' }))
      .toEqual(['app.asar.unpacked/dist-electron/db-compact.worker.js.map']);
  });

  // 1.5.3 review. Breaks: a default extension or the optional ClamAV scanner
  // is bundled with `sourcemap: 'inline'` — its whole source at the end of
  // the script, no .map file anywhere — and ships, because only the files
  // inside app.asar were read.
  it('finds an inline map at the end of a script beside app.asar, reading only scripts and stylesheets', () => {
    const files: Record<string, string> = {
      'default-extensions/sarv-sender-check/dist/index.js': 'run();\n//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==\n',
      'optional-extensions/clamav-scan/index.js': 'scan();\n//# sourceMappingURL=data:application/json;base64,e30=',
      'default-extensions/other/dist/index.js': 'clean();\n',
      'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node': '\u0000binary',
    };
    const read: string[] = [];
    const found = shippedSourceMaps({ ...none, resourceFiles: Object.keys(files), readResource: (file) => { read.push(file); return files[file]!; } });
    expect(found).toEqual([
      'default-extensions/sarv-sender-check/dist/index.js (inline source map)',
      'optional-extensions/clamav-scan/index.js (inline source map)',
    ]);
    expect(read).not.toContain('app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node');
  });

  // Breaks: `sourcemap: 'inline'` puts the whole map, sources included, at the
  // end of the bundle, and no .map file exists to notice.
  it('finds an inline map at the end of a script or stylesheet', () => {
    const files: Record<string, string> = {
      'dist/assets/a.js': 'run();\n//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==\n',
      'dist/assets/b.css': 'a{}\n/*# sourceMappingURL=data:application/json;base64,e30= */',
      'dist-electron/main.js': 'main();\n',
    };
    const found = shippedSourceMaps({ ...none, archiveFiles: Object.keys(files), readArchive: (file) => files[file] });
    expect(found).toEqual(['app.asar/dist/assets/a.js (inline source map)', 'app.asar/dist/assets/b.css (inline source map)']);
  });

  // Breaks: the check fails every release over bundled code that only
  // mentions the text (Sentry's stack-trace parser does), or over a hidden
  // map's absent reference.
  it('passes a clean app', () => {
    const files: Record<string, string> = {
      'dist-electron/main.js': 'const re = /\\/\\/# sourceMappingURL=data:(.*)/;\nparse(re);\n',
      'dist/assets/index.js': 'x();\n//# sourceMappingURL=index.js.map\n',
      'node_modules/better-sqlite3/package.json': '{}',
    };
    expect(shippedSourceMaps({
      archiveFiles: Object.keys(files), readArchive: (file) => files[file],
      resourceFiles: ['app.asar.unpacked/x.node', 'extensions.config.json', 'default-extensions/x/dist/index.js'],
      readResource: () => 'x();\n//# sourceMappingURL=index.js.map\n',
    })).toEqual([]);
  });

  it.each([
    ['//# sourceMappingURL=data:application/json;base64,e30=', true],
    ['x();\n//@ sourceMappingURL=data:application/json,{}', true],
    ['x();\n//# sourceMappingURL=data:application/json,{}\n\n  ', true],
    ['x();\n//# sourceMappingURL=data:application/json,{}\ny();', false],
    ['x(); //# sourceMappingURL=data:application/json,{}', false],
    ['x();\n//# sourceMappingURL=app.js.map', false],
    ['no map', false],
  ])('reads %j as an inline map: %s', (text, inline) => {
    expect(hasInlineSourceMap(text)).toBe(inline);
  });

  it('names maps by extension, in any case', () => {
    expect(['a.js.map', 'b.css.MAP', 'c.map'].every(isSourceMapFile)).toBe(true);
    expect(['map.js', 'a.mapx', 'sitemap.xml'].some(isSourceMapFile)).toBe(false);
  });
});

describe('the release workflow', () => {
  type Step = { name?: string; run?: string; uses?: string };
  const release = parseYaml(readFileSync(fileURLToPath(new URL('../../../../../.github/workflows/release.yml', import.meta.url)), 'utf8')) as {
    jobs: Record<string, { steps: Step[] }>;
  };
  const steps = release.jobs['build'].steps;
  const at = (predicate: (step: Step) => boolean) => steps.findIndex(predicate);

  // Breaks: the check is dropped, runs before packaging (reads nothing), or
  // after the upload (the artifact is already on its way to publishing).
  it('checks every packed app for source maps after packaging and before the upload', () => {
    const check = at((step) => step.run?.trim() === 'node scripts/verify-no-source-maps.mjs apps/desktop/release');
    const pack = at((step) => /electron-builder .*--publish never/.test(step.run ?? ''));
    const upload = at((step) => (step.uses ?? '').startsWith('actions/upload-artifact@'));
    expect(check).toBeGreaterThan(pack);
    expect(pack).toBeGreaterThan(-1);
    expect(upload).toBeGreaterThan(check);
  });
});

// Heavy by design (whole bodies, corpora, builds): the CI time limit, see heavy-test-timeout.ts.
describe('the renderer build', { timeout: heavyTestTimeout(620) }, () => {
  const saved = process.env.SENTRY_AUTH_TOKEN;
  afterEach(() => {
    if (saved === undefined) delete process.env.SENTRY_AUTH_TOKEN;
    else process.env.SENTRY_AUTH_TOKEN = saved;
  });

  async function buildConfig(token: string | undefined) {
    vi.resetModules();
    if (token === undefined) delete process.env.SENTRY_AUTH_TOKEN;
    else process.env.SENTRY_AUTH_TOKEN = token;
    const { default: config } = await import('../../../vite.config');
    const resolved = await (config as (env: { mode: string; command: string }) => Promise<{ build?: { sourcemap?: unknown }; plugins?: unknown[] }>)({ mode: 'production', command: 'build' });
    const plugins = (resolved.plugins ?? []).flat(5) as Array<{ name?: string } | null | false>;
    return { sourcemap: resolved.build?.sourcemap, sentry: plugins.some((plugin) => Boolean(plugin && /sentry/i.test(plugin.name ?? ''))) };
  }

  // THE regression: a build with no Sentry token wrote renderer maps and
  // nothing deleted them, so they shipped in app.asar.
  it('writes no source maps when nothing uploads them', async () => {
    expect(await buildConfig(undefined)).toEqual({ sourcemap: false, sentry: false });
  });

  // Breaks: Sentry stops getting the maps it symbolicates with, or the
  // shipped bundles point at map files that were deleted.
  it('writes hidden maps for the Sentry upload, which deletes them', async () => {
    expect(await buildConfig('token')).toEqual({ sourcemap: 'hidden', sentry: true });
  });
});
