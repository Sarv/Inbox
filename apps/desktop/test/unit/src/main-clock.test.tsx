// @vitest-environment happy-dom
import { act } from 'react';
import { expect, it, vi } from 'vitest';

import { clockPattern } from '../../../src/utils/clock';

const seen = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/bootstrap/renderer-logging', () => ({}));
vi.mock('../../../src/bootstrap/app-settings-sync', () => ({}));
vi.mock('../../../src/sentry', () => ({ initSentryRenderer: () => {} }));
vi.mock('../../../src/appearance', () => ({ initAppearance: () => {} }));
vi.mock('../../../src/utils/frame-key-forwarding', () => ({ installFrameKeyForwarding: () => {} }));
vi.mock('../../../src/store/email-store', () => ({ useEmailStore: { getState: () => ({}) } }));
vi.mock('../../../src/components/SentryErrorBoundary', () => ({ SentryErrorBoundary: ({ children }: { children: unknown }) => children }));
vi.mock('../../../src/components/attachment-viewer/AttachmentTransferProvider', () => ({ AttachmentTransferProvider: ({ children }: { children: unknown }) => children }));
vi.mock('../../../src/App', () => ({ default: () => { seen.push(clockPattern()); return null; } }));

// Breaks (LT-019): the window never hears what clock the computer has, and every time in it is
// written with AM and PM on a computer that writes 13:30.
it('hands the clock of the computer to the window before the first render', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = '<div id="root"></div>';
  (window as unknown as { electronAPI: object }).electronAPI = { clock: { hourCycle: 'h23', language: 'en-GB' } };
  await act(async () => { await import('../../../src/main'); });
  expect(seen[0]).toBe('HH:mm');
});
