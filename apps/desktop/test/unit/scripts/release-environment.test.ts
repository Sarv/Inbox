import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

/**
 * Which committed jobs use the release secrets, and the `release` GitHub
 * Environment they run in (CASA 6.7.1). The secrets are REPOSITORY-level
 * Actions secrets, by the owner's decision; the environment admits only `v*`
 * tags and holds no secrets, so the jobs in it read the repository copies (a
 * job falls back to a repository secret of the same name). What this test
 * keeps true: only the release jobs that need a secret reference one, and
 * they run in the environment, so only a `v*` tag can run them.
 *
 * What breaks if this goes red: a job reads a secret outside the environment
 * (a branch could then run it), a pull-request or other committed workflow
 * starts reading signing secrets, docs/RELEASING.md stops listing a secret the
 * release reads (and a rebuilt repository's next release silently ships
 * without it), or the docs claim again that the secrets live in the
 * environment, or tell a reader to delete them. It checks committed files
 * only: a repository secret can still be read by any workflow that someone
 * with write access pushes to a branch, which no test here can prevent.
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

  // Breaks: CI (pull requests) or another committed workflow starts reading a
  // release secret, which it can, since they are repository secrets.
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

  // Breaks: a secret the workflow reads is missing from the list of
  // repository secrets to set, so a rebuilt repository's first release builds
  // without it (no Gmail sign-in, an unsigned app, or a failed publish).
  it('lists every secret the release reads', () => {
    const read = secretsRead(release);
    expect(read).toEqual(expect.arrayContaining(['APPLE_CERTIFICATE_P12', 'UPDATE_SIGNING_KEY', 'SENTRY_AUTH_TOKEN']));
    expect(read.filter((name) => !releasing.includes(`\`${name}\``))).toEqual([]);
  });

  // Breaks: the one-time setup loses the step that restricts which refs can
  // run the jobs that read secrets (the tag rule).
  it('keeps the one-time setup steps', () => {
    expect(releasing).toContain('environment: release');
    expect(releasing).toMatch(/Ref type: Tag\*, pattern `v\*`/);
    expect(releasing).toContain('gh secret set <NAME> --repo Sarv/Inbox');
  });

  // Changed deliberately (1.5.4, CASA 6.7.1): this test used to require the
  // step that deleted the repository-level copies after moving every secret
  // into the environment. The owner decided the secrets stay repository
  // secrets, so the page now says so, and must never tell a reader to delete
  // them. Breaks: the page claims again that the secrets live in the
  // environment (an assessor reads it against the real settings), or a
  // reader follows a delete step and the next release ships unsigned or
  // without its update key.
  it('says the secrets are repository secrets and the environment holds none, and never says to delete one', () => {
    expect(releasing).toContain('is a **repository-level** Actions secret');
    expect(releasing).toContain('holds **no secrets of its own**');
    expect(releasing).not.toContain('gh secret delete');
    expect(releasing).not.toMatch(/Every secret the release reads lives in/);
  });
});
