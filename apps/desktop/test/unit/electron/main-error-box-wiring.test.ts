import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * main.ts's own error boxes (CASA 6.2.1) — a source guard, because main.ts
 * cannot be imported by a test (it starts the app). The box text is decided
 * by tested helpers (calendarFileErrorBox, localDataResetErrorBox, both on
 * errorBoxText); this proves main.ts goes through them, for a release, and
 * logs the error's kind.
 *
 * What breaks if this file fails: a release shows an error's own text again —
 * a calendar file's full path, or a folder in the user's profile when a data
 * reset fails — or the failure leaves no line saying what kind it was.
 */

const source = readFileSync(new URL('../../../electron/main.ts', import.meta.url), 'utf8');

describe('main.ts error boxes', () => {
  // Breaks: the calendar box is built from error.message in main.ts again.
  it('builds the calendar-file box with calendarFileErrorBox for a release, and logs errorDiagnostic', () => {
    expect(source).toContain('const box = calendarFileErrorBox(error, isReleaseBundle());');
    expect(source).toContain("logger.warn('[Main] A calendar file could not be read.', errorDiagnostic(error));");
  });

  // Breaks: the failed-reset box quotes the startup error in a release again.
  it('builds the failed-reset box with localDataResetErrorBox for a release, and logs errorDiagnostic', () => {
    expect(source).toContain('const box = localDataResetErrorBox(localDataStartup.failure.error, isReleaseBundle());');
    expect(source).toContain("logger.error('[Main] Local data reset could not be completed.', errorDiagnostic(localDataStartup.failure.error));");
  });

  // Breaks: a release shows an extension's own failure text (a path, whatever
  // its code threw) in Settings and to its panels again, or a development build
  // loses it (core's ExtensionHost `showErrorDetails`).
  it('shows extension failure details only in a development build', () => {
    expect(source).toContain('showErrorDetails: !isReleaseBundle(),');
  });

  // Breaks: a thrown falsy value no longer stops the launch before it opens
  // data (the old code stopped only on a truthy error message).
  it('stops on any startup reset failure, whatever was thrown', () => {
    expect(source).toContain('catch (error) { return { erased: false, failure: { error } }; }');
    expect(source).toContain('const localDataBootstrapOnly = localDataStartup.failure !== null ||');
  });

  // Breaks: a new box in main.ts shows an error's message directly. Every
  // showErrorBox here takes fixed text or a box a helper built.
  it('shows no error message directly in any box', () => {
    const boxes = source.split('\n').filter((line) => line.includes('showErrorBox('));
    expect(boxes.length).toBeGreaterThanOrEqual(2);
    // A helper's box (`box.message`) is fine; any other `.message`, a
    // stringified error or an interpolated one is not.
    for (const line of boxes) expect(line, line).not.toMatch(/(?<!\bbox)\.message\b|String\(err|\$\{[^}]*err/);
    // The rule above still catches what main.ts used to do.
    expect("dialog.showErrorBox('X', error instanceof Error ? error.message : 'y');").toMatch(/(?<!\bbox)\.message\b/);
    expect('dialog.showErrorBox(\'X\', `${localDataStartup.error}\\n\\nadvice`);').toMatch(/\$\{[^}]*err/);
  });
});
