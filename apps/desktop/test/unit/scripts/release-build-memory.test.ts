import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

/**
 * The memory the release gives the type check. Node takes its heap limit from
 * the machine: about 2 GB on GitHub's 7 GB Macs, while the type check of the
 * desktop app needs about 2.5 GB. No other check sees it, because they all run
 * on Linux with twice the limit: the first 1.6.0 build passed every test and
 * then ran out of memory in the macOS job.
 */

type Step = { name?: string; run?: string; env?: Record<string, string> };

const RELEASE = fileURLToPath(new URL('../../../../../.github/workflows/release.yml', import.meta.url));
const build = (parseYaml(readFileSync(RELEASE, 'utf8')) as { jobs: Record<string, { steps: Step[] }> }).jobs['build'];
const typeChecks = build.steps.filter((step) => /\btsc\b|type-check/.test(step.run ?? ''));

/** The heap limit a step sets for Node, in MB, or 0 when it sets none. */
const heapLimitOf = (step: Step) => Number(/--max-old-space-size=(\d+)/.exec(step.env?.['NODE_OPTIONS'] ?? '')?.[1] ?? 0);

describe('the memory of the release build', () => {
  // Breaks: the step is renamed or split and the test below passes over nothing.
  it('knows the step that type-checks the app', () => {
    expect(typeChecks.map((step) => step.name)).toEqual(['Build renderer and main']);
  });

  // Breaks: the macOS build dies with "JavaScript heap out of memory", after
  // the tag is pushed and every other check is green.
  it('gives the type check more than the 2 GB a GitHub Mac allows by itself', () => {
    expect(typeChecks.map(heapLimitOf).filter((limit) => limit < 4096)).toEqual([]);
  });
});
