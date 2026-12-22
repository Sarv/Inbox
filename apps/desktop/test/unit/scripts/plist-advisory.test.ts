import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

// CVE-2026-124078 (plist < 5.0.1: a crafted BINARY property list exhausts
// memory) is on the audit's ignore list because electron-builder's plist 3.1.0
// has no binary parser (SECURITY.md, "Dependency advisories"). The list hides
// the CVE for every version and path.
//
// What breaks if this file fails: a plist that really is vulnerable got
// installed and the dependency scan stays green, or the entry is no longer
// needed. Move plist to 5.0.1 or later, then remove the ignore entry and this test.

const require = createRequire(import.meta.url);
const entry = createRequire(require.resolve('app-builder-lib')).resolve('plist');
const root = entry.slice(0, entry.lastIndexOf(`${join('node_modules', 'plist')}`) + join('node_modules', 'plist').length);
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };

describe('the plist electron-builder uses', () => {
  it('is the version the ignore entry was justified for, with no binary parser', () => {
    expect(version.split('.')[0]).toBe('3');
    const sources = readdirSync(join(root, 'lib')).filter((name) => name.endsWith('.js'));
    expect(sources).toContain('parse.js');
    for (const name of [entry, ...sources.map((file) => join(root, 'lib', file))]) {
      expect(readFileSync(name, 'utf8'), `${dirname(name)} reads binary property lists`).not.toMatch(/parseBinary|bplist/i);
    }
  });
});
