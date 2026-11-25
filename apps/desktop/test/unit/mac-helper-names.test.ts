import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

// The macOS helper apps keep Electron's CFBundleName ("Electron Helper") unless
// the build renames them, and macOS shows that name in its own prompts: 1.5.0
// asked users to 'Allow "Electron" to find devices on local networks?'.

const require = createRequire(import.meta.url);
const { brandMacHelperNames } = require('../../build/mac-helper-names.js') as {
  brandMacHelperNames: (options: { frameworksDir: string; productFilename: string; plist?: unknown }) => Promise<string[]>;
};
// electron-builder's own plist reader and writer, the one the build step uses.
const plist = require('app-builder-lib/out/util/plist.js') as {
  parsePlistFile: (file: string) => Promise<Record<string, unknown>>;
  savePlistFile: (file: string, data: unknown) => Promise<void>;
};

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

/** A Frameworks folder laid out the way electron-builder leaves it before signing. */
async function frameworks(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'inbox-helper-names-'));
  roots.push(root);
  const dir = join(root, 'Sarv Inbox.app', 'Contents', 'Frameworks');
  const helpers: Array<[string, string]> = [
    ['Sarv Inbox Helper', 'Electron Helper'],
    ['Sarv Inbox Helper (GPU)', 'Electron Helper (GPU)'],
    ['Sarv Inbox Helper (Plugin)', 'Electron Helper (Plugin)'],
    ['Sarv Inbox Helper (Renderer)', 'Electron Helper (Renderer)'],
  ];
  for (const [bundle, electronName] of helpers) {
    await mkdir(join(dir, `${bundle}.app`, 'Contents'), { recursive: true });
    await plist.savePlistFile(join(dir, `${bundle}.app`, 'Contents', 'Info.plist'), {
      CFBundleName: electronName,
      CFBundleDisplayName: bundle,
      CFBundleExecutable: bundle,
      CFBundleIdentifier: 'com.sarv.sarvinbox.helper',
      LSEnvironment: { MallocNanoZone: '0' },
    });
  }
  // Not helpers: frameworks the builder must leave alone.
  await mkdir(join(dir, 'Electron Framework.framework', 'Resources'), { recursive: true });
  await writeFile(join(dir, 'Electron Framework.framework', 'Resources', 'Info.plist'), 'untouched');
  await mkdir(join(dir, 'Squirrel.framework'), { recursive: true });
  return dir;
}
const infoOf = (dir: string, bundle: string) => plist.parsePlistFile(join(dir, `${bundle}.app`, 'Contents', 'Info.plist'));

describe('brandMacHelperNames', () => {
  // Breaks: a helper keeps "Electron Helper…" as its name, and a macOS prompt
  // about it says "Electron" instead of Sarv Inbox.
  it('names every helper after its own bundle', async () => {
    const dir = await frameworks();
    expect(await brandMacHelperNames({ frameworksDir: dir, productFilename: 'Sarv Inbox' })).toEqual([
      'Sarv Inbox Helper', 'Sarv Inbox Helper (GPU)', 'Sarv Inbox Helper (Plugin)', 'Sarv Inbox Helper (Renderer)',
    ]);
    for (const bundle of ['Sarv Inbox Helper', 'Sarv Inbox Helper (GPU)', 'Sarv Inbox Helper (Renderer)']) {
      expect((await infoOf(dir, bundle)).CFBundleName).toBe(bundle);
    }
  });

  // Breaks: rewriting the name drops another key (the executable or bundle id
  // a helper is launched and signed by, or its environment), or touches the
  // Electron framework's own plist.
  it('changes only CFBundleName', async () => {
    const dir = await frameworks();
    await brandMacHelperNames({ frameworksDir: dir, productFilename: 'Sarv Inbox' });
    expect(await infoOf(dir, 'Sarv Inbox Helper (GPU)')).toEqual({
      CFBundleName: 'Sarv Inbox Helper (GPU)',
      CFBundleDisplayName: 'Sarv Inbox Helper (GPU)',
      CFBundleExecutable: 'Sarv Inbox Helper (GPU)',
      CFBundleIdentifier: 'com.sarv.sarvinbox.helper',
      LSEnvironment: { MallocNanoZone: '0' },
    });
    expect(await readFile(join(dir, 'Electron Framework.framework', 'Resources', 'Info.plist'), 'utf8')).toBe('untouched');
  });

  // Breaks: the universal build, which runs afterPack on each slice and again
  // on the merged app, ends with different plists per slice (the merge fails)
  // or rewrites an already-correct file.
  it('is idempotent and byte-stable', async () => {
    const dir = await frameworks();
    await brandMacHelperNames({ frameworksDir: dir, productFilename: 'Sarv Inbox' });
    const file = join(dir, 'Sarv Inbox Helper.app', 'Contents', 'Info.plist');
    const first = await readFile(file, 'utf8');
    const writes: string[] = [];
    await brandMacHelperNames({
      frameworksDir: dir,
      productFilename: 'Sarv Inbox',
      plist: { parsePlistFile: plist.parsePlistFile, savePlistFile: async (path: string) => { writes.push(path); } },
    });
    expect(writes).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(first);
  });

  // Breaks: the product is renamed or the builder's layout changes, the step
  // finds nothing, and a release ships with "Electron" prompts again unnoticed.
  it('fails the build when it finds no helper', async () => {
    const dir = await frameworks();
    await expect(brandMacHelperNames({ frameworksDir: dir, productFilename: 'Other Name' })).rejects.toThrow(/no "Other Name Helper\*\.app"/);
  });

  // Breaks: a product or bundle named with "Electron" passes the check that
  // exists to keep that word out of the prompts.
  it('fails the build when a helper would still say Electron', async () => {
    const dir = await frameworks();
    await mkdir(join(dir, 'Sarv Inbox Helper (Electron).app', 'Contents'), { recursive: true });
    await plist.savePlistFile(join(dir, 'Sarv Inbox Helper (Electron).app', 'Contents', 'Info.plist'), { CFBundleName: 'x' });
    await expect(brandMacHelperNames({ frameworksDir: dir, productFilename: 'Sarv Inbox' })).rejects.toThrow(/still named/);
  });
});

describe('afterPack wiring', () => {
  // Breaks: the step is written but never runs, or runs after signing (the
  // signature no longer matches the plist and Gatekeeper rejects the app), or
  // is lost to the .gitignore rule that hides apps/desktop/build/*.
  it('renames the helpers on macOS in afterPack, which runs before signing, and is tracked', async () => {
    const hook = await readFile(new URL('../../build/afterPack.js', import.meta.url), 'utf8');
    const darwin = hook.indexOf("if (electronPlatformName === 'darwin') {");
    const call = hook.indexOf('await brandMacHelperNames({');
    expect(darwin).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(darwin);
    expect(call).toBeLessThan(hook.indexOf('if (dead.length === 0) return'));
    expect(hook).toContain("frameworksDir: join(appOutDir, `${appName}.app`, 'Contents', 'Frameworks')");
    const macPackager = await readFile(require.resolve('app-builder-lib/out/macPackager.js'), 'utf8');
    expect(macPackager.indexOf('await this.info.emitAfterPack(')).toBeLessThan(macPackager.lastIndexOf('await this.doSignAfterPack('));
    const gitignore = await readFile(new URL('../../../../.gitignore', import.meta.url), 'utf8');
    expect(gitignore).toContain('!apps/desktop/build/mac-helper-names.js');
  });

  // Breaks: electron-builder starts setting CFBundleName itself (this step
  // becomes dead weight) or stops renaming the helper bundles this step keys on.
  it('matches what electron-builder does to the helpers', async () => {
    const electronMac = await readFile(require.resolve('app-builder-lib/out/electron/electronMac.js'), 'utf8');
    expect(electronMac).toContain('helperPlist.CFBundleDisplayName = `${appInfo.productName} Helper`;');
    expect(electronMac).not.toMatch(/helper\w*\.CFBundleName\s*=/i);
  });
});

describe('Local Network usage description', () => {
  // Breaks: a Local Network prompt the app itself raises (its own DNS lookups
  // for spam blocklists go straight to the network's DNS server) gives the
  // user no reason, or the key ends up outside the macOS Info.plist.
  it('explains in the macOS Info.plist why the app may reach the local network', () => {
    const desktop = require('../../package.json') as { build: { mac: { extendInfo?: Record<string, string> } } };
    const reason = desktop.build.mac.extendInfo?.NSLocalNetworkUsageDescription ?? '';
    expect(reason).toMatch(/^Sarv Inbox /);
    expect(reason).toMatch(/DNS server/);
  });
});
