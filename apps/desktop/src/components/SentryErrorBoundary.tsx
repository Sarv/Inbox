import * as Sentry from '@sentry/electron/renderer';
import { Component, type ErrorInfo, type ReactNode } from 'react';

import { crashReportsAllowed } from '../sentry';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  /** Whether a report of this error went to Sarv: the user said yes and Sentry is on. */
  reported: boolean;
}

/** What the fallback says. "Reported" only when a report went: never to a user who declined. */
export const CRASH_FALLBACK_REPORTED = 'Sarv Inbox hit an unexpected error and a report was sent to Sarv. Reloading usually recovers.';
export const CRASH_FALLBACK_NOT_REPORTED = 'Sarv Inbox hit an unexpected error. Reloading usually recovers.';

/**
 * Top-level React error boundary that reports uncaught render errors to Sentry
 * (with the React component stack attached) and shows a minimal recovery UI.
 *
 * We forward to Sentry's `captureException` directly rather than pulling in
 * `@sentry/react`, whose `ErrorBoundary` would need its bundled `@sentry/core`
 * to match the one inside `@sentry/electron`. The fallback uses inline styles
 * so it still renders when a crash has broken the styled component tree.
 *
 * The fallback says a report was sent only when one was: the user said yes to
 * crash reports (main's answer, read per event by `crashReportsAllowed`) and
 * Sentry is enabled (a build with a DSN). Otherwise the capture is dropped by
 * the renderer's own filter, and the fallback says nothing about reporting.
 */
export class SentryErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, reported: false };

  static getDerivedStateFromError(): Partial<State> {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Decided with the same rule the renderer's beforeSend applies, at the
    // same moment, so the sentence and the capture cannot disagree.
    const reported = crashReportsAllowed() && Sentry.isEnabled();
    Sentry.captureException(error, {
      contexts: { react: { componentStack: info.componentStack } },
    });
    this.setState({ reported });
  }

  private handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;

    return (
      <div
        role="alert"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100vh',
          gap: '1rem',
          fontFamily: 'system-ui, sans-serif',
          color: '#e5e7eb',
          background: '#111827',
          padding: '2rem',
          textAlign: 'center',
        }}
      >
        <h1 style={{ fontSize: '1.25rem', fontWeight: 600 }}>Something went wrong</h1>
        <p style={{ maxWidth: '28rem', color: '#9ca3af' }}>
          {this.state.reported ? CRASH_FALLBACK_REPORTED : CRASH_FALLBACK_NOT_REPORTED}
        </p>
        <button
          type="button"
          onClick={this.handleReload}
          style={{
            padding: '0.5rem 1rem',
            borderRadius: '0.5rem',
            border: 'none',
            background: '#2563eb',
            color: '#fff',
            fontSize: '0.875rem',
            cursor: 'pointer',
          }}
        >
          Reload
        </button>
      </div>
    );
  }
}
