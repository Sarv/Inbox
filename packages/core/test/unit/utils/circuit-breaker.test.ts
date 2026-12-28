import { describe, expect, it } from 'vitest';

import { CircuitBreakers } from '../../../src/utils/circuit-breaker';

describe('CircuitBreakers', () => {
  // Breaks (LT-136): twenty lookups already on their way when a blocklist refuses log the same
  // warning four times, and each one keeps the list unasked for longer.
  it('opens once for lookups that fail together, for one cooldown', () => {
    let now = 0;
    const breakers = new CircuitBreakers({ failureThreshold: 5, cooldownMs: 100, now: () => now });
    const opened = Array.from({ length: 20 }, () => { now += 1; return breakers.failed('zen'); });
    expect(opened.filter(Boolean)).toHaveLength(1);
    expect(opened[4]).toBe(true);
    now = 105;
    expect(breakers.isClosed('zen')).toBe(true);
  });

  // Breaks: after the cooldown one refusal retires the list again, or an answer does not forgive it.
  it('takes a full run of failures to open again', () => {
    let now = 0;
    const breakers = new CircuitBreakers({ failureThreshold: 2, cooldownMs: 100, now: () => now });
    breakers.failed('zen');
    expect(breakers.failed('zen')).toBe(true);
    now = 200;
    expect(breakers.failed('zen')).toBe(false);
    breakers.succeeded('zen');
    expect(breakers.failed('zen')).toBe(false);
    expect(breakers.failed('zen')).toBe(true);
  });
});
