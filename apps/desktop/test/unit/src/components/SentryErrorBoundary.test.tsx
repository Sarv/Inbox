// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CRASH_FALLBACK_NOT_REPORTED,
  CRASH_FALLBACK_REPORTED,
  SentryErrorBoundary,
} from '../../../../src/components/SentryErrorBoundary';
import { useCrashReportChoiceStore, type CrashReportChoice } from '../../../../src/services/crash-report-choice';
import { cleanup, render } from '../../../helpers/render';

/**
 * What the crash fallback tells the user about reporting (CASA L-8: crash
 * reports are off until the user says yes).
 *
 * What breaks if this goes red: a user who declined crash reports — or a build
 * with no crash reporting at all — is told "the crash has been reported", which
 * reads as the app sending data they said no to; or a user who said yes is no
 * longer told a report went.
 */

const sentry = vi.hoisted(() => ({ captureException: vi.fn(), isEnabled: vi.fn(() => true) }));
vi.mock('@sentry/electron/renderer', () => sentry);

function Boom(): never {
  throw new Error('render failed');
}

function crash(choice: CrashReportChoice | null, sentryEnabled: boolean): string {
  useCrashReportChoiceStore.setState({ choice });
  sentry.isEnabled.mockReturnValue(sentryEnabled);
  const view = render(<SentryErrorBoundary><Boom /></SentryErrorBoundary>);
  return view.find('[role="alert"] p')?.textContent ?? '';
}

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  sentry.captureException.mockReset();
  // React reports the caught render error on the console; keep the run quiet.
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  consoleError.mockRestore();
  useCrashReportChoiceStore.setState({ choice: null });
});

describe('SentryErrorBoundary fallback', () => {
  // THE finding: the fallback said "the crash has been reported" to users who
  // had declined crash reports.
  it.each<CrashReportChoice | null>(['no', 'unasked', null])('says nothing about a report when the answer is %s', (choice) => {
    const text = crash(choice, true);
    expect(text).toBe(CRASH_FALLBACK_NOT_REPORTED);
    expect(text).not.toMatch(/report/i);
  });

  // Breaks: a build without a DSN (no crash reporting configured) claims a
  // report went even though Sentry never started.
  it('says nothing about a report when Sentry is not running, even after a yes', () => {
    expect(crash('yes', false)).toBe(CRASH_FALLBACK_NOT_REPORTED);
  });

  // Breaks: a user who said yes is no longer told the report went.
  it('says a report was sent when the user said yes and Sentry is running', () => {
    expect(crash('yes', true)).toBe(CRASH_FALLBACK_REPORTED);
  });

  // Breaks: the boundary stops handing the error to Sentry at all, so a
  // consenting user's crash is never reported (the renderer's beforeSend is
  // what drops it for everyone else).
  it('hands the error to Sentry with the component stack, whatever the answer', () => {
    crash('no', true);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const [error, hint] = sentry.captureException.mock.calls[0] as [Error, { contexts: { react: { componentStack: string } } }];
    expect(error.message).toBe('render failed');
    expect(hint.contexts.react.componentStack).toContain('Boom');
  });
});
