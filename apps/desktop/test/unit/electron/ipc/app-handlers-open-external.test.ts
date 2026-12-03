import { beforeEach, describe, expect, it, vi } from 'vitest';

// `app:openExternal` is how the renderer hands a URL to the OS; the URL is
// typically a link clicked in a message. It goes through the external-link
// gate, whose refusal line is warn, which a release app.log keeps. What breaks
// if this file fails: a refused link's address (its host, path and query, from
// the mail) reaches app.log; a link from a message opens without the warning
// (CASA 5.1.2) or the renderer can skip it; the app's own links start asking;
// or the Security page's count / "Forget all" stop working.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  warn: vi.fn(),
  info: vi.fn(),
  openExternal: vi.fn(async (_url: string) => {}),
  showMessageBox: vi.fn(async (..._args: unknown[]) => ({ response: 1, checkboxChecked: false })),
  fromWebContents: vi.fn((_contents: unknown): unknown => null),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (n: string, fn: (...a: any[]) => any) => h.handlers.set(n, fn) },
  shell: { openExternal: (url: string) => h.openExternal(url) },
  dialog: { showMessageBox: (...args: unknown[]) => h.showMessageBox(...args) },
  BrowserWindow: { fromWebContents: (contents: unknown) => h.fromWebContents(contents) },
}));
// app-handlers reads the bundled package.json for the version at load time.
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return { ...actual, readFileSync: (p: string, ...rest: unknown[]) =>
    (String(p).endsWith('package.json') ? '{"version":"0.0.0"}' : (actual.readFileSync as any)(p, ...rest)) };
});
vi.mock('@sarvinbox/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sarvinbox/core')>()),
  createLogger: () => ({ info: h.info, warn: h.warn, error: () => {}, debug: () => {} }),
}));
vi.mock('../../../../electron/sentry', () => ({ crashReportChoice: () => 'unasked', setCrashReportsEnabled: () => {} }));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));

import { registerAppHandlers } from '../../../../electron/ipc/app-handlers';
import { resetFakeCoreDb, state as coreDb } from '../../../../electron/services/__testing__/fake-core-db';
import { REMEMBERED_HOSTS_BLOB_KEY } from '../../../../electron/services/external-link-gate';

const WINDOW = { isDestroyed: () => false };
const SENDER = { id: 1 };
const open = (url: unknown) => h.handlers.get('app:openExternal')!({ sender: SENDER }, url);
const call = async (channel: string) => h.handlers.get(channel)!({ sender: SENDER });

beforeEach(() => {
  h.handlers.clear();
  h.warn.mockReset();
  h.info.mockReset();
  h.openExternal.mockReset().mockResolvedValue(undefined);
  h.showMessageBox.mockReset().mockResolvedValue({ response: 1, checkboxChecked: false });
  h.fromWebContents.mockReset().mockReturnValue(WINDOW);
  resetFakeCoreDb();
  registerAppHandlers();
});

describe('app:openExternal — what reaches the log', () => {
  // Breaks: the refusal line writes the whole link. Changed deliberately: the
  // scheme check moved from this handler into the external-link gate, which
  // every path shares, so the line is the gate's.
  it('logs a refused link by its scheme only', async () => {
    await expect(open('file:///Users/SENTINEL-user/Payslip-SENTINEL.pdf')).resolves.toEqual({ success: false, error: 'Unsupported URL scheme' });
    await expect(open('ms-word:ofe|u|https://SENTINEL.example/doc.docx')).resolves.toMatchObject({ success: false });

    expect(h.openExternal).not.toHaveBeenCalled();
    expect(h.showMessageBox).not.toHaveBeenCalled();
    expect(h.warn.mock.calls).toEqual([
      ['[ExternalLink] Refused a link with an unsupported scheme:', 'file:'],
      ['[ExternalLink] Refused a link with an unsupported scheme:', 'ms-word:'],
    ]);
  });

  // Breaks: a value that is not a URL string (a broken renderer) is written as
  // it came.
  it('logs a non-URL or non-string value by kind', async () => {
    await open('SENTINEL words, no scheme');
    await open({ href: 'SENTINEL' });

    expect(h.warn.mock.calls).toEqual([
      ['[ExternalLink] Refused a link with an unsupported scheme:', 'unparseable'],
      ['[ExternalLink] Refused a link with an unsupported scheme:', 'not-a-string:object'],
    ]);
  });

  // Breaks: the app's own links (the Sarv logo) start asking, or an allowed
  // open writes a line.
  it('opens an app link without asking and logs nothing', async () => {
    await expect(open('https://sarv.com')).resolves.toEqual({ success: true });

    expect(h.openExternal).toHaveBeenCalledWith('https://sarv.com/');
    expect(h.showMessageBox).not.toHaveBeenCalled();
    expect(h.warn).not.toHaveBeenCalled();
    expect(h.info).not.toHaveBeenCalled();
  });
});

describe('app:openExternal — the warning (CASA 5.1.2)', () => {
  // Changed deliberately: a link to any other site used to open at once. It
  // now asks first, attached to the window that sent the request, and Cancel
  // (the default) opens nothing.
  it('asks before a link from a message, in the sending window, and Cancel opens nothing', async () => {
    await expect(open('https://example.com/SENTINEL')).resolves.toEqual({ success: false, cancelled: true });

    expect(h.fromWebContents).toHaveBeenCalledWith(SENDER);
    expect(h.showMessageBox).toHaveBeenCalledOnce();
    expect(h.showMessageBox.mock.calls[0][0]).toBe(WINDOW);
    expect(h.showMessageBox.mock.calls[0][1]).toMatchObject({ type: 'warning', detail: expect.stringMatching(/^example\.com\n/) });
    expect(h.openExternal).not.toHaveBeenCalled();
    // The answer is logged by its booleans, never the address.
    expect(JSON.stringify([...h.info.mock.calls, ...h.warn.mock.calls])).not.toContain('SENTINEL');
    expect(JSON.stringify([...h.info.mock.calls, ...h.warn.mock.calls])).not.toContain('example.com');
  });

  // Breaks: "Open link" does not open the link.
  it('opens the link when the user chooses Open link', async () => {
    h.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    await expect(open('https://example.com/page')).resolves.toEqual({ success: true });
    expect(h.openExternal).toHaveBeenCalledWith('https://example.com/page');
  });

  // Breaks: the OS failing to open a link is reported with its message (which
  // can quote the address), or rejects into the renderer.
  it('answers a fixed error when the browser cannot be opened', async () => {
    h.openExternal.mockRejectedValueOnce(new Error('Failed to open https://SENTINEL.example'));
    await expect(open('https://sarv.com/')).resolves.toEqual({ success: false, error: 'The link could not be opened' });
  });

  // Breaks: a second request while the warning is open stacks another dialog.
  it('answers busy while a warning is already open in the window', async () => {
    let release!: (answer: { response: number; checkboxChecked: boolean }) => void;
    h.showMessageBox.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const first = open('https://example.com/1');
    await expect(open('https://example.com/2')).resolves.toEqual({ success: false, error: 'Another link is waiting for an answer' });
    release({ response: 1, checkboxChecked: false });
    await expect(first).resolves.toEqual({ success: false, cancelled: true });
    expect(h.showMessageBox).toHaveBeenCalledOnce();
  });
});

describe('app:openTranslation — the Translate menu item', () => {
  const translate = (text: unknown, target: unknown) => h.handlers.get('app:openTranslation')!({ sender: SENDER }, text, target);

  // Breaks: the app's own Translate command shows the link warning, or main
  // opens a different address than the one it builds from the text.
  it('opens the Google Translate page main builds, without a warning', async () => {
    await expect(translate('Hallo Welt & SENTINEL', 'en')).resolves.toEqual({ success: true });
    expect(h.openExternal).toHaveBeenCalledExactlyOnceWith(
      'https://translate.google.com/?sl=auto&tl=en&text=Hallo%20Welt%20%26%20SENTINEL',
    );
    expect(h.showMessageBox).not.toHaveBeenCalled();
  });

  // THE boundary: the renderer cannot send its own address through here.
  // Breaks: a URL, an oversized text or a smuggled target opens anything other
  // than the Translate page with that text.
  it('refuses non-string, oversized or malformed input, and never opens an address it was sent', async () => {
    for (const [text, target] of [
      [{ url: 'https://evil.example/' }, 'en'],
      [42, 'en'],
      ['x'.repeat(5001), 'en'],
      ['hello', 'en&u=https://evil.example/'],
      ['hello', undefined],
    ] as const) {
      await expect(translate(text, target)).resolves.toEqual({ success: false, error: 'This message cannot be sent for translation' });
    }
    expect(h.openExternal).not.toHaveBeenCalled();

    await translate('https://evil.example/', 'en');
    expect(h.openExternal).toHaveBeenCalledExactlyOnceWith('https://translate.google.com/?sl=auto&tl=en&text=https%3A%2F%2Fevil.example%2F');
  });

  // Breaks: the message's text reaches app.log on a refusal or an open.
  it('never logs the text', async () => {
    await translate('SENTINEL secret words', 'en');
    await translate(`SENTINEL ${'x'.repeat(5001)}`, 'en');
    await translate('SENTINEL', 'SENTINEL');
    const lines = JSON.stringify([...h.info.mock.calls, ...h.warn.mock.calls]);
    expect(lines).not.toContain('SENTINEL');
    expect(h.warn).toHaveBeenCalledWith('[App] Refused a translation request:', 'string(5010 chars)', 'string(2 chars)');
  });

  // Breaks: making our own Translate command quiet also silences a
  // translate.google.com link in a MESSAGE, which proxies any site.
  it('still warns, with no "Don\'t ask again", for a Translate link from mail', async () => {
    await expect(open('https://translate.google.com/translate?sl=auto&tl=en&u=https://evil.example/')).resolves.toEqual({ success: false, cancelled: true });
    await expect(open('https://translate.google.com/?sl=auto&tl=en&text=hello')).resolves.toEqual({ success: false, cancelled: true });
    expect(h.showMessageBox).toHaveBeenCalledTimes(2);
    for (const [, options] of h.showMessageBox.mock.calls as unknown as Array<[unknown, Electron.MessageBoxOptions]>) {
      expect(options.checkboxLabel).toBeUndefined();
    }
    expect((h.showMessageBox.mock.calls[0] as unknown as [unknown, Electron.MessageBoxOptions])[1].detail).toContain('It goes on to: evil.example');
    expect(h.openExternal).not.toHaveBeenCalled();
  });
});

describe('Security → remembered link sites', () => {
  // Breaks: the Security page shows a wrong count, or "Forget all" leaves a
  // site that still opens without asking.
  it('counts the remembered sites and forgets them all', async () => {
    h.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: true });
    await open('https://news.example/');
    await expect(call('security:getRememberedLinkSites')).resolves.toEqual({ success: true, data: { count: 1 } });

    await expect(call('security:forgetRememberedLinkSites')).resolves.toEqual({ success: true, data: { count: 0 } });
    await open('https://news.example/');
    expect(h.showMessageBox).toHaveBeenCalledTimes(2);
  });

  // Breaks: an unreadable store is shown as "no sites" (the opposite fact), or
  // its error text reaches the renderer or the log.
  it('says the list could not be read rather than answering zero', async () => {
    coreDb.blobs.set(REMEMBERED_HOSTS_BLOB_KEY, Buffer.from('{"hosts":["SENTINEL.example"]'));
    const answer = await call('security:getRememberedLinkSites');
    expect(answer).toEqual({ success: false, error: expect.stringContaining("couldn't be read") });
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('SENTINEL');

    // Forgetting clears even a damaged list.
    await expect(call('security:forgetRememberedLinkSites')).resolves.toEqual({ success: true, data: { count: 0 } });
  });

  // Breaks: "Forget all" answers 0 when the store could not be read afterwards.
  it('reports a forget it could not confirm', async () => {
    coreDb.fail.add('blob-read');
    await expect(call('security:forgetRememberedLinkSites')).resolves.toMatchObject({ success: false });
  });
});
