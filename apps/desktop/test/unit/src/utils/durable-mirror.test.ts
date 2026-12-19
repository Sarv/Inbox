import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { afterEach, describe, expect, it } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { warnIfNotStored } from '../../../../src/utils/durable-mirror';

// What breaks if this file fails (CASA 3.1.4, "a failed write answers false"):
// main now answers `success: false` for an account list, active-account pointer
// or setting it did not store, and the window drops that answer unread — the
// failure is silent again — or a failed call surfaces as an unhandled rejection.

let logs: CapturedLogs | null = null;
afterEach(() => { logs?.stop(); logs = null; });

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('warnIfNotStored', () => {
  // Breaks: a write main refused looks like one it stored.
  it('logs an answer of success: false, naming only the kind of value', async () => {
    logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    warnIfNotStored('The account list', Promise.resolve({ success: false, error: 'acct-me-x-com--imap-x-com was refused' }));
    await settle();
    expect(logs.lines).toEqual([expect.stringMatching(/WARN.*The account list was not stored by the main process/)]);
    // The answer's own text (which can name an account) never reaches the log.
    expect(logs.containing('acct-me')).toEqual([]);
  });

  // Breaks: a failed call (no channel, a torn-down window) is an unhandled
  // rejection instead of a log line.
  it('logs a call that failed, without throwing', async () => {
    logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    expect(() => warnIfNotStored('A setting', Promise.reject(new Error('no handler for appSettings:set')))).not.toThrow();
    await settle();
    expect(logs.lines).toEqual([expect.stringMatching(/WARN.*A setting could not be sent to the main process/)]);
    expect(logs.containing('appSettings:set')).toEqual([]);
  });

  // Breaks: every ordinary write (or a bridge that answers nothing, as in tests
  // and the web build) writes a warning.
  it.each([[{ success: true }], [undefined], [null], ['ok']])('stays quiet for %j', async (answer) => {
    logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    warnIfNotStored('The active account', answer);
    warnIfNotStored('The active account', Promise.resolve(answer));
    await settle();
    expect(logs.lines).toEqual([]);
  });
});
