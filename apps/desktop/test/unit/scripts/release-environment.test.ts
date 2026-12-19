import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

/**
 * The release secrets are usable only by version-tag releases (CASA 6.7.1):
 * they live in the `release` GitHub Environment, which admits only `v*` tags,
 * and only the release jobs that need them reference it.
 *
 * What breaks if this goes red: a job reads a secret without the environment
 * (then the secret must exist at repository level, where any branch's
 * workflow can read it), a pull-request or other workflow starts reading
 * signing secrets, or docs/RELEASING.md stops listing a secret the user must
 * put in the environment — and the next release silently ships without it.
 */

type Job = { environment?: string | { name?: string }; permissions?: Record<string, string>; steps?: unknown[] };
type Workflow = { on?: unknown; jobs: Record<string, Job> };

const WORKFLOWS = fileURLToPath(new URL('../../../../../.github/workflows/', import.meta.url));
const text = (name: string) => readFileSync(`${WORKFLOWS}${name}`, 'utf8');
const parsed = (name: string) => parseYaml(text(name)) as Workflow;

/** Every stored secret a piece of YAML reads; GITHUB_TOKEN is minted per run, not stored. */
function secretsRead(yaml: unknown): string[] {
  const names = [...JSON.stringify(yaml).matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1]);
  return [...new Set(names)].filter((name) => name !== 'GITHUB_TOKEN').sort();
}

const environmentOf = (job: Job) => (typeof job.environment === 'string' ? job.environment : job.environment?.name);

const release = parsed('release.yml');

describe('the release environment', () => {
  // THE rule: a job that reads a stored secret, or can mint the Windows
  // signing token (id-token: write), runs in the `release` environment.
  it('holds every release job that reads a secret or can mint a signing token', () => {
    const outside = Object.entries(release.jobs)
      .filter(([, job]) => secretsRead(job).length > 0 || job.permissions?.['id-token'] === 'write')
      .filter(([, job]) => environmentOf(job) !== 'release')
      .map(([name]) => name);
    expect(outside).toEqual([]);
  });

  // Breaks: the jobs that need the secrets move or are renamed and this test
  // passes over nothing; or the test suite is put in the environment (it reads
  // no secret, and would then wait for approvals and count as a deployment).
  it('is used by exactly the build and publish jobs', () => {
    const inside = Object.entries(release.jobs).filter(([, job]) => environmentOf(job) === 'release').map(([name]) => name);
    expect(inside.sort()).toEqual(['build', 'publish']);
    expect(secretsRead(release.jobs['build']).length).toBeGreaterThan(0);
    expect(secretsRead(release.jobs['publish']).length).toBeGreaterThan(0);
  });

  // Breaks: a secret is read at the workflow level (env: or a top-level
  // expression), where no environment applies.
  it('leaves no secret outside a job', () => {
    const { jobs: _jobs, ...rest } = release;
    expect(secretsRead(rest)).toEqual([]);
  });

  // Breaks: the release stops running from a version tag (the environment's
  // only admitted ref), so every run is refused, or starts on something else.
  it('still runs on a pushed version tag', () => {
    expect(release.on).toMatchObject({ push: { tags: ['v*.*.*'] } });
  });
});

describe('every other workflow', () => {
  const others = readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name) && name !== 'release.yml');

  // Breaks: CI (pull requests) or another workflow needs a release secret,
  // which would have to be put back at repository level.
  it('reads no stored secret', () => {
    expect(others).toContain('ci.yml');
    const readers = others.flatMap((name) => secretsRead(parsed(name)).map((secret) => `${name}: ${secret}`));
    expect(readers).toEqual([]);
  });

  // Breaks: a pull_request_target workflow runs a fork's code with this
  // repository's secrets and token — the hole docs/RELEASING.md forbids.
  it('never runs on pull_request_target', () => {
    const offenders = [...others, 'release.yml'].filter((name) => /\bpull_request_target\b/.test(text(name)));
    expect(offenders).toEqual([]);
  });
});

describe('docs/RELEASING.md', () => {
  const releasing = readFileSync(fileURLToPath(new URL('../../../../../docs/RELEASING.md', import.meta.url)), 'utf8');

  // Breaks: a secret the workflow reads is missing from the list the user
  // copies into the environment, so the first release after the move builds
  // without it (no Gmail sign-in, an unsigned app, or a failed publish).
  it('lists every secret the release reads', () => {
    const read = secretsRead(release);
    expect(read).toEqual(expect.arrayContaining(['APPLE_CERTIFICATE_P12', 'UPDATE_SIGNING_KEY', 'SENTRY_AUTH_TOKEN']));
    expect(read.filter((name) => !releasing.includes(`\`${name}\``))).toEqual([]);
  });

  // Breaks: the one-time setup loses the step that actually restricts the
  // secrets (the tag rule, deleting the repository-level copies).
  it('keeps the one-time setup steps', () => {
    expect(releasing).toContain('environment: release');
    expect(releasing).toMatch(/Ref type: Tag\*, pattern `v\*`/);
    expect(releasing).toContain('gh secret delete <NAME> --repo Sarv/Inbox');
  });
});
