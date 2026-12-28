import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { describe, it, expect, afterEach, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { closeSendNoticesOf, useSendNoticeStore } from '../../../../src/store/send-notice';
import { AttachmentNotSentError, reportSendFailure } from '../../../../src/utils/send-failure';

/**
 * Shared by every compose surface (new compose, inline reply, inline forward).
 * The user-facing invariant is that a send failure is ALWAYS surfaced — a
 * swallowed error looks exactly like a successful send, and the mail is lost.
 *
 * Changed on purpose (EXT-P8): it is told in the app's own notice, which stays
 * until it is closed, not in a system `alert()` that stops the whole window.
 */
const shown = () => useSendNoticeStore.getState().notices.map(({ text, problem }) => ({ text, problem }));

describe('reportSendFailure', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useSendNoticeStore.setState({ notices: [] });
  });

  const stub = () => { vi.spyOn(console, 'error').mockImplementation(() => {}); };

  // Changed (2026-11-23): the log line used to carry the whole error; it now
  // names the failure's kind (see the next test). The dialog is unchanged.
  it('tells the user the reason and logs the failure', () => {
    stub();
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      reportSendFailure(new Error('535 auth failed'));
      expect(shown()).toEqual([{ text: 'The message was not sent. 535 auth failed', problem: true }]);
      expect(logs.containing('Failed to send email (Error)')).toHaveLength(1);
    } finally {
      logs.stop();
    }
  });

  // Breaks: "Failed to send email: <error>" — a send's error text (the server's
  // 5xx reply, "No encryption key for <recipients>") quotes the recipients, and
  // the renderer's errors reach app.log, a release build included. The user
  // still reads the full text in the dialog; the log keeps only its kind.
  it('logs the kind of failure, never the recipients the error text names', () => {
    const SENTINEL = 'sentinel-rcpt';
    stub();
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      reportSendFailure(Object.assign(new Error(`550 5.1.1 <${SENTINEL}@localhost>: no such user`), { code: 'EENVELOPE' }));
      reportSendFailure(`No encryption key for ${SENTINEL}@example.org`);
      expect(shown()[0]!.text).toBe(`The message was not sent. 550 5.1.1 <${SENTINEL}@localhost>: no such user`);
      expect(logs.containing(SENTINEL)).toEqual([]);
      expect(logs.containing('Failed to send email (EENVELOPE)')).toHaveLength(1);
      expect(logs.containing('Failed to send email (')).toHaveLength(2);
    } finally {
      logs.stop();
    }
  });

  // THE fault (LT-105). Breaks: "The message was not sent" stays on screen beside
  // "Sent" after the same message went out, or takes the notice about another
  // message with it.
  it('goes when the message is sent again from its composer, and only that one', () => {
    stub();
    reportSendFailure(new Error('one'), 'composer-1');
    reportSendFailure(new AttachmentNotSentError('Not sent: two'), 'composer-2');
    reportSendFailure(new Error('three'));
    closeSendNoticesOf('composer-1');
    expect(shown().map((n) => n.text)).toEqual(['Not sent: two', 'The message was not sent. three']);
    // A send that names no composer closes nothing.
    closeSendNoticesOf(undefined);
    expect(shown()).toHaveLength(2);
    closeSendNoticesOf('composer-2');
    expect(shown().map((n) => n.text)).toEqual(['The message was not sent. three']);
  });

  // CASA 5.2.1 (2026-12). Breaks: the user said Cancel to main's question
  // about an attachment and is then told the send FAILED, or the note naming
  // the file reaches app.log.
  it("shows main's note about a declined attachment as written, and logs no file name", () => {
    stub();
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      reportSendFailure(new AttachmentNotSentError('Not sent: you chose not to send "SENTINEL-report.xls", whose contents don\'t match its file type.'));
      expect(shown()).toEqual([{ text: 'Not sent: you chose not to send "SENTINEL-report.xls", whose contents don\'t match its file type.', problem: true }]);
      expect(logs.containing('SENTINEL')).toEqual([]);
      expect(logs.containing('Failed to send email')).toEqual([]);
      expect(logs.containing('Not sent: an attachment was declined or unreadable')).toHaveLength(1);
    } finally {
      logs.stop();
    }
  });

  it('shows a string rejection verbatim instead of "undefined"', () => {
    // IPC rejections often surface as plain strings; the user must see the actual
    // reason, not the word "undefined" (which is what reading `.message` off a
    // string produced).
    stub();
    expect(() => reportSendFailure('socket closed')).not.toThrow();
    expect(shown()).toEqual([{ text: 'The message was not sent. socket closed', problem: true }]);
  });

  // The regression that mattered: `(null as Error).message` threw a TypeError
  // from inside this handler, which escaped the compose catch and showed the user
  // nothing at all — a send that silently looked fine. Every rejection value,
  // including null/undefined, must still produce a notice.
  it('still tells the user when the rejection value is null or undefined', () => {
    for (const value of [null, undefined]) {
      stub();
      expect(() => reportSendFailure(value)).not.toThrow();
      expect(shown()).toEqual([{ text: 'The message was not sent. Please try again.', problem: true }]);
    }
  });
});
