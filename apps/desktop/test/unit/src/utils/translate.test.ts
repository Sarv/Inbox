import { TRANSLATE_MAX_CHARS } from '@sarvinbox/core/app-links';
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { openTranslation, TRANSLATE_TARGET_LANGUAGE } from '../../../../src/utils/translate';

/**
 * The Translate menu item's renderer half. What breaks if this file fails: the
 * renderer builds (and so chooses) the address again instead of sending only
 * the text and language to main; a long message is sent past the limit main
 * enforces, so Translate refuses it; or a failure writes the message to the log.
 */

const openTranslationIpc = vi.fn(async (_text: string, _target: string) => ({ success: true }));
let logs: CapturedLogs;

beforeEach(() => {
  openTranslationIpc.mockReset().mockResolvedValue({ success: true });
  vi.stubGlobal('window', { electronAPI: { app: { openTranslation: openTranslationIpc } } });
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => {
  logs.stop();
  vi.unstubAllGlobals();
});

describe('openTranslation', () => {
  // Breaks: an address crosses to main, or the cleaned body stops being preferred.
  it('sends the cleaned body and the target language, never an address', () => {
    openTranslation({ cleanBody: 'Hallo Welt', rawBody: '<p>raw</p>' });
    expect(openTranslationIpc).toHaveBeenCalledExactlyOnceWith('Hallo Welt', TRANSLATE_TARGET_LANGUAGE);
    expect(TRANSLATE_TARGET_LANGUAGE).toBe('en');
  });

  // Breaks: a long message is refused by main's limit instead of being cut to it.
  it('cuts the text to TRANSLATE_MAX_CHARS, falling back to the raw body', () => {
    openTranslation({ cleanBody: '', rawBody: 'y'.repeat(TRANSLATE_MAX_CHARS + 50) });
    expect(openTranslationIpc.mock.calls[0][0]).toHaveLength(TRANSLATE_MAX_CHARS);
  });

  // Breaks: a missing email or a non-string body throws in the menu handler.
  it('does nothing without an email, and sends empty text for a body that is not text', () => {
    openTranslation(null);
    expect(openTranslationIpc).not.toHaveBeenCalled();
    openTranslation({ cleanBody: { html: 'x' } });
    expect(openTranslationIpc).toHaveBeenCalledWith('', 'en');
  });

  // Breaks: a dead bridge is an unhandled rejection, or its log line quotes the message.
  it('logs a failed hand-off by its kind only', async () => {
    openTranslationIpc.mockRejectedValueOnce(new Error('IPC gone while sending SENTINEL text'));
    openTranslation({ cleanBody: 'SENTINEL text' });
    await Promise.resolve();
    await Promise.resolve();
    expect(logs.containing('Translate could not be opened')).toHaveLength(1);
    expect(logs.containing('SENTINEL')).toEqual([]);
  });
});
