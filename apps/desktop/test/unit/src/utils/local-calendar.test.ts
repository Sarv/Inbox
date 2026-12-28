import { isUserFacingError } from '@sarvinbox/core/user-facing-error';
import { describe, expect, it } from 'vitest';

import { addLocalDays, dateInTimeZone, instantToWallClock, isNonexistentLocalTimeError, NONEXISTENT_LOCAL_TIME, startOfLocalDate, validateTimeZone, wallClockToInstant } from '../../../../src/utils/local-calendar';

/** The error `run` throws; fails the test when it throws nothing. */
const thrown = (run: () => unknown): unknown => { try { run(); } catch (error) { return error; } throw new Error('Expected a throw'); };

describe('local calendar timezone arithmetic', () => {
  it('round-trips a timezone independent of the machine', () => {
    expect(wallClockToInstant('2026-10-21T09:30', 'Asia/Kolkata')).toBe(Date.parse('2026-10-21T04:00:00Z'));
    expect(instantToWallClock(Date.parse('2026-10-21T04:00:00Z'), 'Asia/Kolkata')).toBe('2026-10-21T09:30');
    expect(dateInTimeZone(Date.parse('2026-10-21T01:00Z'), 'America/Los_Angeles')).toBe('2026-10-20');
  });
  it('rejects a nonexistent spring-forward hour', () => {
    expect(() => wallClockToInstant('2026-03-08T02:30', 'America/New_York')).toThrow('does not exist');
  });
  it('chooses the earlier instant in a repeated fall-back hour', () => {
    expect(wallClockToInstant('2026-11-01T01:30', 'America/New_York')).toBe(Date.parse('2026-11-01T05:30Z'));
  });
  it('handles a thirty-minute DST transition', () => {
    expect(() => wallClockToInstant('2026-10-04T02:15', 'Australia/Lord_Howe')).toThrow('does not exist');
    expect(instantToWallClock(wallClockToInstant('2026-10-04T02:45', 'Australia/Lord_Howe'), 'Australia/Lord_Howe')).toBe('2026-10-04T02:45');
  });
  it('finds a real day boundary when local midnight does not exist', () => {
    const boundary = startOfLocalDate('2026-09-06', 'America/Santiago');
    expect(instantToWallClock(boundary, 'America/Santiago')).toBe('2026-09-06T01:00');
    expect(dateInTimeZone(boundary - 1, 'America/Santiago')).toBe('2026-09-05');
    expect(() => wallClockToInstant('2026-09-06T00:00', 'America/Santiago')).toThrow('does not exist');
  });
  it('represents a wholly skipped local date as an empty interval', () => {
    const boundary = startOfLocalDate('2011-12-30', 'Pacific/Apia');
    expect(boundary).toBe(startOfLocalDate('2011-12-31', 'Pacific/Apia'));
    expect(dateInTimeZone(boundary, 'Pacific/Apia')).toBe('2011-12-31');
    expect(dateInTimeZone(boundary - 1, 'Pacific/Apia')).toBe('2011-12-29');
  });
  it('adds calendar days across month/year boundaries and validates input', () => {
    expect(addLocalDays('2024-02-28', 2)).toBe('2024-03-01');
    expect(addLocalDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(() => addLocalDays('2026-02-30', 1)).toThrow();
    expect(() => wallClockToInstant('2026-02-30T09:00', 'UTC')).toThrow();
    expect(() => wallClockToInstant('2026-02-20T25:00', 'UTC')).toThrow();
    expect(() => instantToWallClock(0, 'Not/AZone')).toThrow('This time zone is not known.');
  });
});

// CASA 6.2.1: every refusal here reaches the calendar editor through IPC, so
// it is a sentence written for the user (a UserFacingError). Code that steps
// over a skipped local time branches on the code, never on the words. Breaks
// if a refusal stops being shown, or the time zone a stranger's invitation
// named is quoted back.
describe('what a refused date or time says', () => {
  it('marks a skipped local time with its code, as a sentence for the user', () => {
    const skipped = thrown(() => wallClockToInstant('2026-03-08T02:30', 'America/New_York'));
    expect(isNonexistentLocalTimeError(skipped)).toBe(true);
    expect((skipped as { code?: string }).code).toBe(NONEXISTENT_LOCAL_TIME);
    expect(isUserFacingError(skipped)).toBe(true);
    expect(isNonexistentLocalTimeError(new Error('That local time does not exist'))).toBe(false);
    expect(isNonexistentLocalTimeError(null)).toBe(false);
  });

  it('refuses an unknown time zone without quoting it', () => {
    const unknown = thrown(() => validateTimeZone('Sentinel/Zone'));
    expect(isUserFacingError(unknown)).toBe(true);
    expect((unknown as Error).message).not.toContain('Sentinel');
    expect(() => validateTimeZone('x'.repeat(101))).toThrow('Choose a valid timezone.');
  });

  it('words an invalid date for the user', () => {
    const invalid = thrown(() => addLocalDays('2026-02-30', 1));
    expect(isUserFacingError(invalid)).toBe(true);
    expect((invalid as Error).message).toBe('Invalid calendar date.');
  });
});
