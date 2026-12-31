import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { gte, minVersion } from 'semver';
import { describe, expect, it } from 'vitest';

/**
 * The tar that unpacks extension archives, guarded by version.
 *
 * tar before 8.0.2 carries the December 2026 advisories: a symbolic link that
 * escapes the extraction folder, PAX headers that rename or resize an entry,
 * and small archives that exhaust memory or hang the extraction
 * (GHSA-mhqm-9wj8-w7r4, GHSA-ffhw-4r4q-5cwv, GHSA-7c32-79xj-j3jp and others).
 * The audit gate cannot see a return to such a tar here: electron-builder and
 * node-gyp still require tar 7 at build time, so the root package.json lists
 * those advisories' CVEs in `pnpm.auditConfig.ignoreCves` (SECURITY.md,
 * "Dependency advisories"), and that list hides them on every path, the app's
 * own included. This test is the check the ignore list took away.
 *
 * The advisories of 29 and 30 December 2026 ended with 8.2.1. The gate stops the
 * two high ones by itself; tar 7 has nearly all the others too, so the report
 * always lists them, and would look the same with an old tar in the app.
 */

/** The first tar with every advisory of December 2026 fixed. */
const FIRST_FIXED_TAR = '8.2.1';

/** The version of tar that a module at `fromFile` (relative to this test) loads. */
function tarVersionSeenFrom(fromFile: string): string {
  const from = fileURLToPath(new URL(fromFile, import.meta.url));
  const manifest = createRequire(from).resolve('tar/package.json');
  return (JSON.parse(readFileSync(manifest, 'utf-8')) as { version: string }).version;
}

describe('tar used to unpack extension archives', () => {
  // Breaks: installing an extension from the marketplace unpacks its archive with
  // a tar that has the December 2026 extraction advisories, and the audit gate
  // stays green because the ignore list covers them.
  it('is a fixed version for the installer in the app', () => {
    const version = tarVersionSeenFrom('../../../../electron/services/extension-marketplace.ts');
    expect(gte(version, FIRST_FIXED_TAR), `tar ${version} is older than ${FIRST_FIXED_TAR}`).toBe(true);
  });

  // Breaks: the build seeds the default extensions into the app with the same
  // vulnerable tar, from archives it downloaded.
  it('is a fixed version for the build-time extension seed', () => {
    const version = tarVersionSeenFrom('../../../../scripts/prefetch-default-extensions.mjs');
    expect(gte(version, FIRST_FIXED_TAR), `tar ${version} is older than ${FIRST_FIXED_TAR}`).toBe(true);
  });

  // Breaks: the declared range lets a fresh lockfile resolve a vulnerable tar.
  it('is required by the desktop package at a fixed version or later', () => {
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../../../package.json', import.meta.url)), 'utf-8')
    ) as { dependencies: Record<string, string> };
    const range = manifest.dependencies.tar;
    expect(minVersion(range)?.version, `range ${range}`).toSatisfy((min: string) =>
      gte(min, FIRST_FIXED_TAR)
    );
  });
});
