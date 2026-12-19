/**
 * The time limit for a test that does real work on a large input: megabytes of
 * mail, a whole corpus, a real database, a real build.
 *
 * vitest gives every test 5 s. CI runs the suite under coverage on a shared
 * GitHub runner, and such a test runs many times slower there than in
 * `pnpm test:coverage` on a developer machine: on run 50460186134 (2026-12-19)
 * the heavy HTML-to-text tests ran 5.6 to 9 times slower, and an earlier
 * measurement across the suite found a median of 5.8 times, p99 17 and a worst
 * case of 32. Nine new tests that took 0.6 to 1.6 s locally failed CI that way,
 * by timing out, with nothing wrong in the code.
 *
 * So a heavy test's limit is what it takes locally under coverage, times
 * `CI_SLOWDOWN`, and never below vitest's default. It is room for a slow
 * machine, NOT a bound on the work: these tests prove their complexity with
 * their own size and cost assertions, never with the clock.
 */

/** How many times slower than a local coverage run a CI runner may be. */
export const CI_SLOWDOWN = 25;

/** vitest's own default, the floor. */
const VITEST_DEFAULT_TIMEOUT_MS = 5_000;

/**
 * The timeout for a test (or a `describe` block's tests) whose slowest case
 * takes `localCoverageMs` under `pnpm test:coverage` on a developer machine.
 */
export function heavyTestTimeout(localCoverageMs: number): number {
  if (!Number.isFinite(localCoverageMs) || localCoverageMs <= 0) {
    throw new RangeError('heavyTestTimeout: localCoverageMs must be a positive number');
  }
  return Math.max(VITEST_DEFAULT_TIMEOUT_MS, Math.ceil(localCoverageMs * CI_SLOWDOWN));
}
