import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A contacts call that names an account whose runtime is not open. What breaks
// if this fails: the refusal used to read "storage not available for account
// <id>" — and an account id spells out its owner's address
// (`acct-<local part>-<domain>--<host>`), so the address went back to the
// window and into app.log through the handler's error line (CLAUDE.md,
// Logging). It must refuse with the fixed sentence, never fall back to the
// active account, and log the account only by its label.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  primary: { getContact: vi.fn(async () => ({ id: 'c-active' })) },
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {}, shell: {}, app: { getPath: () => '/tmp' },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.primary,
  getStorageFor: () => null,
  getAllAccountRuntimes: () => [],
}));
vi.mock('../../../../electron/services/contact-classification-service', () => ({
  refreshContactClassifications: vi.fn(() => 0),
  refreshOwnContactNames: vi.fn(),
}));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerContactsHandlers } from '../../../../electron/ipc/contacts-handlers';
import { ACCOUNT_UNAVAILABLE_MESSAGE } from '../../../../electron/services/account-target';

const SENTINEL_ID = 'acct-jane-sentinel-example-org--imap-example-org';

describe('contacts — a named account that is not open', () => {
  let logs: CapturedLogs;
  beforeEach(() => {
    h.handlers.clear();
    h.primary.getContact.mockClear();
    registerContactsHandlers();
    logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    return () => logs.stop();
  });

  it('refuses with the fixed sentence, never the id, and does not use the active account', async () => {
    const result = await h.handlers.get('contacts:get')!({}, 'c-1', SENTINEL_ID);

    // Changed deliberately (CASA 6.2.1): the answer now also carries the
    // refusal's stable code, which the window may branch on.
    expect(result).toEqual({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE, code: 'ACCOUNT_UNAVAILABLE' });
    expect(h.primary.getContact).not.toHaveBeenCalled();
    expect(logs.containing('sentinel')).toEqual([]);
    expect(logs.containing('storage not available for acct#')).toHaveLength(1);
  });
});
