import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import {
  DEFAULT_RELEASE_PLATFORMS_PATH,
  RELEASE_MATRIX,
  isWindowsArtifact,
  loadReleasePlatforms,
  releasePlan,
  releasePlanCli,
  releasePlatformsProblems,
} from '../../../../../scripts/lib/release-plan.mjs';

/**
 * Guards "releasing without Windows" (scripts/lib/release-plan.mjs,
 * .github/release-platforms.json, the plan job in release.yml).
 *
 * What breaks if this goes red: a release with the switch off no longer builds
 * exactly the four legs it always did; a release with it on still builds (or
 * publishes) a Windows file nobody signed or checked; or a broken switch file
 * reads as "build everything" or "skip Windows" instead of stopping the release.
 */

// release.yml's build matrix as it stood before the plan job took it over,
// copied from the YAML. "Off" must stay exactly this, leg for leg and key for key.
const MATRIX_BEFORE_THE_SWITCH = [
  {
    name: 'macOS',
    id: 'mac',
    os: 'macos-latest',
    platform: 'mac',
    args: '--mac',
    smoke:
      'apps/desktop/release/mac-universal/Sarv Inbox.app/Contents/MacOS/Sarv Inbox|apps/desktop/release/mac-arm64/Sarv Inbox.app/Contents/MacOS/Sarv Inbox',
    fuses:
      'apps/desktop/release/mac-universal/Sarv Inbox.app|apps/desktop/release/mac-arm64/Sarv Inbox.app|apps/desktop/release/mac/Sarv Inbox.app',
  },
  {
    name: 'Linux x64',
    id: 'linux-x64',
    os: 'ubuntu-22.04',
    platform: 'linux',
    args: '--linux --x64',
    unpacked: 'apps/desktop/release/linux-unpacked',
    fuses: 'apps/desktop/release/linux-unpacked/sarv-inbox',
  },
  {
    name: 'Linux arm64',
    id: 'linux-arm64',
    os: 'ubuntu-22.04-arm',
    platform: 'linux',
    args: '--linux --arm64',
    unpacked: 'apps/desktop/release/linux-arm64-unpacked',
    fuses: 'apps/desktop/release/linux-arm64-unpacked/sarv-inbox',
  },
  {
    name: 'Windows (x64 + arm64)',
    id: 'win-x64-arm64',
    os: 'windows-latest',
    platform: 'win',
    args: '--win --x64 --arm64',
    smoke: 'apps/desktop/release/win-unpacked/Sarv Inbox.exe',
    fuses:
      'apps/desktop/release/win-unpacked/Sarv Inbox.exe|apps/desktop/release/win-arm64-unpacked/Sarv Inbox.exe',
  },
];

const REASON = 'Windows signing is moving; Windows follows in the next release.';
const ALL = { skip: {} };
const NO_WINDOWS = { skip: { windows: REASON } };

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'release-plan-'));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const writeJson = (name: string, value: unknown): string => {
  const file = join(scratch, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
};
const io = (extra: Record<string, unknown> = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    log: (message: string) => out.push(message),
    error: (message: string) => err.push(message),
    ...extra,
  };
};
const artifactsDir = (names: string[]): string => {
  const dir = mkdtempSync(join(scratch, 'artifacts-'));
  for (const name of names) writeFileSync(join(dir, name), 'x');
  return dir;
};

describe('releasePlan', () => {
  // Breaks: with the switch off, a leg is dropped, reordered or changed, so
  // a normal release builds something other than what it always built.
  it('with nothing skipped, builds exactly the matrix release.yml had', () => {
    const plan = releasePlan(ALL);
    expect(plan.matrix).toEqual({ include: MATRIX_BEFORE_THE_SWITCH });
    expect(plan.windows).toBe(true);
    expect(plan.skipped).toEqual([]);
    expect(RELEASE_MATRIX).toEqual(MATRIX_BEFORE_THE_SWITCH);
  });

  // Breaks: skipping Windows still schedules the Windows leg (which would
  // fail at signing, or ship), or drops a macOS/Linux leg with it.
  it('with Windows skipped, builds macOS and both Linux legs, nothing else', () => {
    const plan = releasePlan(NO_WINDOWS);
    expect(plan.matrix.include.map((leg) => leg.id)).toEqual(['mac', 'linux-x64', 'linux-arm64']);
    expect(plan.matrix.include).toEqual(MATRIX_BEFORE_THE_SWITCH.slice(0, 3));
    expect(plan.windows).toBe(false);
    expect(plan.skipped).toEqual([{ platform: 'windows', name: 'Windows', reason: REASON }]);
  });

  // Breaks: a caller that edits the plan it was handed changes the next one.
  it('hands out copies, not the shared legs', () => {
    releasePlan(ALL).matrix.include[0].os = 'changed';
    expect(releasePlan(ALL).matrix.include[0].os).toBe('macos-latest');
  });
});

describe('the release-platforms.json switch', () => {
  // Breaks: a typo or a wider skip ("macos", a list, an empty reason) is
  // accepted, so the release builds something nobody reviewed.
  it('accepts "skip": {} and a reasoned Windows skip, and nothing else', () => {
    expect(releasePlatformsProblems(ALL)).toEqual([]);
    expect(releasePlatformsProblems(NO_WINDOWS)).toEqual([]);
    const refused: Array<[unknown, RegExp]> = [
      [[], /JSON object/],
      [{}, /"skip" is missing/],
      [{ skip: [] }, /"skip" must be an object/],
      [{ skip: {}, extra: true }, /unknown key "extra"/],
      [{ skip: { macos: 'x' } }, /skip\.macos: only windows can be skipped/],
      [{ skip: { linux: 'x' } }, /skip\.linux: only windows can be skipped/],
      [{ skip: { windows: '' } }, /non-empty string/],
      [{ skip: { windows: '   ' } }, /non-empty string/],
      [{ skip: { windows: true } }, /non-empty string/],
      [{ skip: { windows: 'x'.repeat(301) } }, /at most 300/],
      [{ skip: { windows: 'two\nlines' } }, /one line of plain text/],
      [{ skip: { windows: 'sneaky ::set-output' } }, /one line of plain text/],
    ];
    for (const [raw, problem] of refused) {
      expect(releasePlatformsProblems(raw).join('\n')).toMatch(problem);
    }
  });

  // Breaks: an unreadable or invalid file reads as a default ("build
  // everything" or "skip Windows") instead of stopping the release.
  it('throws for a missing, non-JSON or invalid file', () => {
    expect(() => loadReleasePlatforms(join(scratch, 'absent.json'))).toThrow(/cannot read/);
    expect(() => loadReleasePlatforms(writeJson('bad.json', '{ skip'))).toThrow(/is not JSON/);
    expect(() => loadReleasePlatforms(writeJson('wrong.json', { skip: { mac: 'x' } }))).toThrow(
      /is invalid:\n {2}- skip\.mac/
    );
  });

  // Breaks: the committed file stops being valid, and every release tag cut
  // from this tree fails at its first job.
  it('the committed file is valid', () => {
    expect(() => loadReleasePlatforms(DEFAULT_RELEASE_PLATFORMS_PATH)).not.toThrow();
  });
});

describe('isWindowsArtifact', () => {
  // Breaks: a Windows file a release without Windows must refuse is not
  // recognised (the installer, its blockmap, the Windows update feed), or a
  // macOS/Linux file is mistaken for one.
  it('knows the Windows files from the macOS and Linux ones', () => {
    for (const name of [
      'Sarv-Inbox-Setup-1.5.3.exe',
      'Sarv-Inbox-Setup-1.5.3.exe.blockmap',
      'latest.yml',
      'Sarv Inbox 1.5.3.msi',
      'sarv-inbox.appx',
      'sarv-inbox.MSIX',
    ]) {
      expect(isWindowsArtifact(name), name).toBe(true);
    }
    for (const name of [
      'sarv-inbox-1.5.3-mac-arm64-amd64.dmg',
      'sarv-inbox-1.5.3-mac-arm64.zip',
      'sarv-inbox-1.5.3-mac-arm64.zip.blockmap',
      'latest-mac.yml',
      'latest-linux.yml',
      'latest-linux-arm64.yml',
      'sarv-inbox-1.5.3-x86_64.AppImage',
      'sarv-inbox-1.5.3-amd64.deb',
      'sarv-inbox-1.5.3-aarch64.rpm',
      'update-manifest.json',
      'SHA256SUMS',
    ]) {
      expect(isWindowsArtifact(name), name).toBe(false);
    }
  });
});

describe('releasePlanCli', () => {
  // Breaks: the plan job stops handing the build job its matrix, or hands
  // one that does not parse back into the same legs.
  it('plan --github-output writes the matrix and whether Windows is built', () => {
    for (const [platforms, ids, windows] of [
      [ALL, ['mac', 'linux-x64', 'linux-arm64', 'win-x64-arm64'], 'true'],
      [NO_WINDOWS, ['mac', 'linux-x64', 'linux-arm64'], 'false'],
    ] as const) {
      const output = join(scratch, `out-${windows}.txt`);
      const sink = io({
        configPath: writeJson(`p-${windows}.json`, platforms),
        env: { GITHUB_OUTPUT: output },
      });
      expect(releasePlanCli(['plan', '--github-output'], sink)).toBe(0);
      const lines = readFileSync(output, 'utf8').trimEnd().split('\n');
      expect(lines).toHaveLength(2);
      const matrix = JSON.parse(lines[0].replace(/^matrix=/, ''));
      expect(matrix.include.map((leg: { id: string }) => leg.id)).toEqual(ids);
      expect(lines[1]).toBe(`windows=${windows}`);
    }
  });

  // Breaks: skipping Windows leaves no trace in the run log, so nobody
  // reading the release run can tell why there is no Windows build.
  it('plan names what it builds and warns, with the reason, about a skipped platform', () => {
    const sink = io({ configPath: writeJson('p.json', NO_WINDOWS) });
    expect(releasePlanCli(['plan'], sink)).toBe(0);
    expect(sink.out).toEqual([
      'Building: macOS, Linux x64, Linux arm64.',
      `::warning::Windows is not built in this release (.github/release-platforms.json): ${REASON}`,
    ]);
  });

  // Breaks: a broken switch file (or a missing GITHUB_OUTPUT) lets the plan
  // job pass with no matrix, instead of stopping the release at its start.
  it('plan fails closed', () => {
    const bad = io({ configPath: writeJson('p.json', { skip: { mac: 'x' } }) });
    expect(releasePlanCli(['plan'], bad)).toBe(1);
    expect(bad.err[0]).toMatch(/^::error::\.github\/release-platforms\.json is invalid/);
    const noOutput = io({ configPath: writeJson('q.json', ALL), env: {} });
    expect(releasePlanCli(['plan', '--github-output'], noOutput)).toBe(1);
    expect(noOutput.err[0]).toMatch(/GITHUB_OUTPUT is not set/);
  });

  // Breaks: a Windows installer, blockmap or feed reaches a release that
  // skipped Windows -- unsigned and unchecked -- and the manifest vouches for it.
  it('check-artifacts refuses any Windows file in a release without Windows', () => {
    const configPath = writeJson('p.json', NO_WINDOWS);
    for (const stray of [
      'Sarv-Inbox-Setup-1.5.3.exe',
      'Sarv-Inbox-Setup-1.5.3.exe.blockmap',
      'latest.yml',
    ]) {
      const sink = io({ configPath });
      const dir = artifactsDir(['sarv-inbox-1.5.3-mac-arm64.zip', 'latest-mac.yml', stray]);
      expect(releasePlanCli(['check-artifacts', dir], sink), stray).toBe(1);
      expect(sink.err[0]).toBe(
        `::error::Windows is skipped in this release (.github/release-platforms.json), but Windows files reached it: ${stray}. Refusing to publish.`
      );
    }
  });

  // Breaks: a clean macOS + Linux release is refused; or, when the switch
  // builds Windows after all, this check (which the workflow runs INSTEAD of
  // the signature check) passes the release with nothing checked.
  it('check-artifacts passes macOS and Linux files, and refuses a tree that builds Windows', () => {
    const files = [
      'sarv-inbox-1.5.3-mac-arm64-amd64.dmg',
      'latest-mac.yml',
      'latest-linux.yml',
      'sarv-inbox-1.5.3-amd64.deb',
    ];
    const skipped = io({ configPath: writeJson('p.json', NO_WINDOWS) });
    expect(releasePlanCli(['check-artifacts', artifactsDir(files)], skipped)).toBe(0);
    expect(skipped.out).toEqual([
      'OK: no Windows files among the 4 release files (Windows is skipped).',
    ]);

    const built = io({ configPath: writeJson('q.json', ALL) });
    expect(releasePlanCli(['check-artifacts', artifactsDir(files)], built)).toBe(1);
    expect(built.err).toEqual([
      '::error::check-artifacts is for a release without Windows, but .github/release-platforms.json builds Windows in this one.',
    ]);
  });

  // Breaks: a typo in the workflow's command line passes silently.
  it('rejects an unknown command, or check-artifacts without a directory', () => {
    const sink = io({ configPath: writeJson('p.json', ALL) });
    expect(releasePlanCli(['build'], sink)).toBe(2);
    expect(releasePlanCli(['check-artifacts'], sink)).toBe(2);
    expect(sink.err[0]).toMatch(/^usage: /);
  });
});

describe('the plan job in release.yml', () => {
  type Step = {
    id?: string;
    name?: string;
    run?: string;
    uses?: string;
    if?: string;
    env?: Record<string, string>;
  };
  type Job = {
    needs?: string | string[];
    outputs?: Record<string, string>;
    permissions?: unknown;
    environment?: unknown;
    strategy?: { matrix?: unknown; 'fail-fast'?: boolean };
    steps: Step[];
  };
  const release = parseYaml(
    readFileSync(
      fileURLToPath(new URL('../../../../../.github/workflows/release.yml', import.meta.url)),
      'utf8'
    )
  ) as { jobs: Record<string, Job> };
  const { plan, build, publish } = release.jobs;

  // Breaks: the build job goes back to a hand-written matrix (and the switch
  // silently stops doing anything), or stops waiting for the plan.
  it('builds exactly the legs the plan job hands over', () => {
    expect(build.needs).toEqual(['plan', 'verify', 'verify-extension-sandbox']);
    expect(build.strategy).toEqual({
      'fail-fast': false,
      matrix: '${{ fromJSON(needs.plan.outputs.matrix) }}',
    });
    expect(plan.outputs).toEqual({
      matrix: '${{ steps.plan.outputs.matrix }}',
      windows: '${{ steps.plan.outputs.windows }}',
    });
    const step = plan.steps.find((candidate) => candidate.id === 'plan');
    expect(step?.run).toBe('node scripts/release-plan.mjs plan --github-output');
  });

  // Breaks: the plan job gains a secret, the release environment or a token
  // it does not need, or starts installing dependencies its script must not have.
  it('runs with nothing but a checkout, and the plan script imports only Node', () => {
    expect(plan.permissions).toBeUndefined();
    expect(plan.environment).toBeUndefined();
    expect(JSON.stringify(plan)).not.toMatch(/secrets\./);
    expect(plan.steps.map((step) => step.uses).filter(Boolean)).toEqual(['actions/checkout@v7']);
    for (const script of [
      '../../../../../scripts/release-plan.mjs',
      '../../../../../scripts/lib/release-plan.mjs',
    ]) {
      const source = readFileSync(fileURLToPath(new URL(script, import.meta.url)), 'utf8');
      const imported = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map(
        (match) => match[1]
      );
      expect(
        imported.every((name) => name.startsWith('node:') || name.startsWith('./')),
        script
      ).toBe(true);
    }
  });

  // Breaks: in a release without Windows, the Windows checks run anyway
  // (and fail on the missing installer) or their skip-mode twins do not run;
  // a missing plan output skips BOTH, publishing unchecked; or a step lands
  // between the latch and gh release create.
  it('picks each Windows check in publish from the plan, failing closed to the full one', () => {
    const steps = publish.steps;
    const files = steps.findIndex((step) => step.run?.includes('verify-pe-signed.mjs'));
    const latch = steps.findIndex((step) =>
      step.run?.includes('scripts/windows-signing.mjs status')
    );
    const create = steps.findIndex((step) => step.run?.includes('gh release create'));
    expect(publish.needs).toEqual(['plan', 'build']);
    expect(files).toBeLessThan(steps.findIndex((step) => step.name === 'Sign the update manifest'));
    expect(create).toBe(latch + 1);
    for (const [index, skipped, built] of [
      [
        files,
        'node scripts/release-plan.mjs check-artifacts artifacts',
        'node scripts/verify-pe-signed.mjs artifacts/*.exe',
      ],
      [
        latch,
        'node scripts/windows-signing.mjs status --previous-release "$GITHUB_REPOSITORY" --windows-skipped',
        'node scripts/windows-signing.mjs status --previous-release "$GITHUB_REPOSITORY"',
      ],
    ] as const) {
      const step = steps[index];
      expect(step.if).toBeUndefined();
      expect(step.env?.WINDOWS_BUILT).toBe('${{ needs.plan.outputs.windows }}');
      expect(step.run).toBe(
        `if [ "$WINDOWS_BUILT" = false ]; then\n  ${skipped}\nelse\n  ${built}\nfi\n`
      );
    }
    expect(steps[latch].env?.GH_TOKEN).toBe('${{ github.token }}');
  });

  // The branch the two steps above take, run for real: only the exact word
  // "false" picks the skip mode; empty (a missing output), "False" or
  // anything else runs the full Windows check.
  it('only an explicit "false" takes the skip mode in bash', () => {
    const script = publish.steps
      .find((step) => step.run?.includes('verify-pe-signed.mjs'))!
      .run!.replace('node scripts/release-plan.mjs check-artifacts artifacts', 'echo skip')
      .replace('node scripts/verify-pe-signed.mjs artifacts/*.exe', 'echo full');
    for (const [value, mode] of [
      ['false', 'skip'],
      ['true', 'full'],
      ['', 'full'],
      ['False', 'full'],
      ['0', 'full'],
    ]) {
      const out = execFileSync('bash', ['-c', script], {
        env: { PATH: process.env.PATH, WINDOWS_BUILT: value },
      });
      expect(out.toString().trim(), JSON.stringify(value)).toBe(mode);
    }
  });
});
