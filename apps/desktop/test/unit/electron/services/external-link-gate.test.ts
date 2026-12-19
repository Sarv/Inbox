import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The external-link gate (CASA 5.1.2): the one way main hands a URL the app
 * did not write to the OS. What breaks if this file fails:
 *  - a link from a message opens a site with no warning (an allowlist that
 *    matches too much, a remembered host that matches a subdomain, an
 *    unreadable store read as "trusted", a dialog whose default is Open);
 *  - the warning hides what it is about (a Unicode look-alike host, a URL too
 *    long to read, no word that http is not secure);
 *  - a frame firing navigations stacks warnings, or a dropped one is lost silently;
 *  - "Don't ask again" forgets the other sites, or is never kept;
 *  - the address, its host or its path reaches app.log.
 */

const h = vi.hoisted(() => ({
  showMessageBox: vi.fn(async (..._args: unknown[]) => ({ response: 1, checkboxChecked: false })),
  openExternal: vi.fn(async (_url: string) => {}),
  fromWebContents: vi.fn((_contents: unknown): unknown => null),
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: (contents: unknown) => h.fromWebContents(contents) },
  dialog: { showMessageBox: (...args: unknown[]) => h.showMessageBox(...args) },
  shell: { openExternal: (url: string) => h.openExternal(url) },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { resetFakeCoreDb, state as coreDb } from '../../../../electron/services/__testing__/fake-core-db';
import {
  CANCEL_BUTTON,
  coreDbRememberedHostStore,
  createExternalLinkGate,
  forgetRememberedLinkHosts,
  linkWarningOptions,
  MAX_REMEMBERED_HOSTS,
  OPEN_BUTTON,
  openAppBuiltUrl,
  openExternalUrl,
  rememberedLinkHostCount,
  REMEMBERED_HOSTS_BLOB_KEY,
  windowOfSender,
  type RememberedHostStore,
} from '../../../../electron/services/external-link-gate';

type Answer = { response: number; checkboxChecked: boolean };

/** A gate over fakes: a memory store (which can be made unreadable), a scripted warning. */
function harness(options: { hosts?: string[]; unreadable?: boolean } = {}) {
  let hosts = [...(options.hosts ?? [])];
  let unreadable = options.unreadable ?? false;
  const store: RememberedHostStore & { hosts: () => string[]; breakReads: (on: boolean) => void } = {
    read: vi.fn(() => {
      if (unreadable) throw new Error('SQLITE_NOTADB: file is not a database');
      return [...hosts];
    }),
    write: vi.fn((next: readonly string[]) => { hosts = [...next]; }),
    clear: vi.fn(() => { hosts = []; }),
    hosts: () => hosts,
    breakReads: (on) => { unreadable = on; },
  };
  const openExternal = vi.fn(async (_url: string) => {});
  const showWarning = vi.fn(async (_parent: object | null, _options: Electron.MessageBoxOptions): Promise<Answer> =>
    ({ response: CANCEL_BUTTON, checkboxChecked: false }));
  const gate = createExternalLinkGate<object>({ openExternal, showWarning, store });
  const answer = (response: number, checkboxChecked = false) =>
    showWarning.mockResolvedValueOnce({ response, checkboxChecked });
  return { gate, store, openExternal, showWarning, answer };
}

const WINDOW = { id: 'main-window' };

let logs: CapturedLogs;
beforeEach(() => {
  vi.clearAllMocks();
  resetFakeCoreDb();
  h.showMessageBox.mockResolvedValue({ response: CANCEL_BUTTON, checkboxChecked: false });
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => { logs.stop(); });

describe('what opens without a warning', () => {
  // Breaks: the app's own buttons (the Sarv logo, the privacy policy, the
  // Microsoft/Google pages in the remove dialog) show the warning.
  it.each([
    'https://sarv.com',
    'https://inbox.sarv.com/privacy-policy.html',
    'https://myaccount.google.com/permissions',
    'https://account.live.com/consent/Manage',
    'https://myapps.microsoft.com',
    'https://tavily.com',
  ])('opens the app link %s at once', async (url) => {
    const { gate, openExternal, showWarning } = harness();
    await expect(gate.open(url, WINDOW)).resolves.toBe('opened');
    expect(showWarning).not.toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith(new URL(url).href);
  });

  // Breaks: an exact-origin rule that is really a prefix, suffix or
  // scheme-blind match lets a look-alike open without a word.
  it.each([
    'https://sarv.com/pricing',
    'https://inbox.sarv.com/other.html',
    'https://sarv.com.evil.example/login',
    'https://sarv.com:8443/',
    'http://sarv.com/',
    'https://www.sarv.com/',
    'https://myaccount.google.com/permissions?continue=https://evil.example',
  ])('warns before %s, which is not an app link', async (url) => {
    const { gate, openExternal, showWarning } = harness();
    await expect(gate.open(url, WINDOW)).resolves.toBe('cancelled');
    expect(showWarning).toHaveBeenCalledOnce();
    expect(openExternal).not.toHaveBeenCalled();
  });

  // Breaks: a mailto: link (which loads no web content) starts asking, or
  // takes a different path than before the gate.
  it('opens a mailto: link at once, whoever wrote it', async () => {
    const { gate, openExternal, showWarning } = harness();
    await expect(gate.open('mailto:someone@evil.example?subject=Hi', WINDOW)).resolves.toBe('opened');
    expect(showWarning).not.toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith('mailto:someone@evil.example?subject=Hi');
  });

  // Breaks: email content opens file:, smb: or a custom protocol handler, or a
  // broken renderer's non-string reaches the OS.
  it.each([
    'file:///Users/me/Payslip.pdf',
    'smb://evil.example/share',
    'ms-word:ofe|u|https://evil.example/doc.docx',
    'javascript:alert(1)',
    'not a url',
    '',
    42,
    null,
    { href: 'https://sarv.com' },
  ])('refuses %s without asking', async (url) => {
    const { gate, openExternal, showWarning } = harness();
    await expect(gate.open(url, WINDOW)).resolves.toBe('refused');
    expect(showWarning).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe('the warning', () => {
  // Breaks: Cancel opens the link anyway, or the dialog is not attached to the window.
  it('opens nothing when the user cancels, or closes the dialog', async () => {
    const { gate, openExternal, showWarning, answer } = harness();
    answer(CANCEL_BUTTON);
    await expect(gate.open('https://evil.example/login', WINDOW)).resolves.toBe('cancelled');
    // Escape / the close box answers cancelId, which is Cancel.
    answer(CANCEL_BUTTON, true);
    await expect(gate.open('https://evil.example/login', WINDOW)).resolves.toBe('cancelled');
    expect(openExternal).not.toHaveBeenCalled();
    expect(showWarning.mock.calls[0][0]).toBe(WINDOW);
  });

  // Breaks: "Open link" opens nothing, or opens something other than what was shown.
  it('opens the address it showed when the user chooses Open link', async () => {
    const { gate, openExternal, store, answer } = harness();
    answer(OPEN_BUTTON);
    await expect(gate.open('https://evil.example/a b?q=1#f', WINDOW)).resolves.toBe('opened');
    expect(openExternal).toHaveBeenCalledWith('https://evil.example/a%20b?q=1#f');
    // Not ticked: nothing is remembered.
    expect(store.write).not.toHaveBeenCalled();
  });

  // Breaks: the dialog defaults to Open (Enter opens the link), has no cancel
  // id (Escape picks Open on some platforms), or pre-ticks "Don't ask again".
  it('is a warning whose default and cancel answer is Cancel, with the checkbox unticked', () => {
    const options = linkWarningOptions(new URL('https://evil.example/login'));
    expect(options).toMatchObject({
      type: 'warning',
      message: 'Open this link in your browser?',
      buttons: ['Open link', 'Cancel'],
      defaultId: CANCEL_BUTTON,
      cancelId: CANCEL_BUTTON,
      checkboxLabel: "Don't ask again for evil.example",
      checkboxChecked: false,
      noLink: true,
    });
    expect(options.buttons![OPEN_BUTTON]).toBe('Open link');
    expect(options.detail).toBe('evil.example\n\nhttps://evil.example/login');
  });

  // Breaks: a look-alike Unicode host (Cyrillic "а" in paypal) is shown as the
  // brand it imitates instead of its punycode.
  it('shows a Unicode host as punycode, on its own line and in the checkbox', () => {
    const options = linkWarningOptions(new URL('https://pаypal.com/login'));
    const [hostLine] = options.detail!.split('\n');
    expect(hostLine).toBe('xn--pypal-4ve.com');
    expect(options.detail).not.toContain('pаypal');
    expect(options.checkboxLabel).toBe("Don't ask again for xn--pypal-4ve.com");
  });

  // Breaks: a user name in front of the host (`https://bank.example@evil.example`)
  // hides the real destination, which the host line must name.
  it('names the real host when the address starts with a decoy user name', () => {
    const options = linkWarningOptions(new URL('https://www.bank.example@evil.example/'));
    expect(options.detail!.split('\n')[0]).toBe('evil.example');
  });

  // Breaks: a very long address (a Translate link carrying a whole message, a
  // tracking URL) makes the dialog unreadable, or loses its start or end.
  it('shortens a long address, keeping its start and its end', () => {
    const url = `https://evil.example/${'x'.repeat(5000)}/end-of-path`;
    const shown = linkWarningOptions(new URL(url)).detail!.split('\n')[2];
    expect(shown.length).toBe(200);
    expect(shown.startsWith('https://evil.example/xxx')).toBe(true);
    expect(shown.endsWith('/end-of-path')).toBe(true);
    expect(shown).toContain('…');
  });

  // Breaks: a host longer than any DNS name (the URL parser allows it) floods
  // the dialog; the end, which names the domain, must survive.
  it('keeps only the end of a host longer than any DNS name', () => {
    const host = `${'a'.repeat(60)}.`.repeat(6) + 'evil.example';
    const shown = linkWarningOptions(new URL(`https://${host}/`)).detail!.split('\n')[0];
    expect(shown.length).toBe(253);
    expect(shown.startsWith('…')).toBe(true);
    expect(shown.endsWith('.evil.example')).toBe(true);
    // A real host is shown exactly.
    expect(linkWarningOptions(new URL('https://a.b.evil.example/')).detail!.split('\n')[0]).toBe('a.b.evil.example');
  });

  // Breaks: an http: link looks as safe as an https: one.
  it('says an http: link is not secure, and an https: one is not flagged', () => {
    expect(linkWarningOptions(new URL('http://evil.example/')).detail).toBe(
      'evil.example\n\nhttp://evil.example/\n\nThis link is not secure (http).',
    );
    expect(linkWarningOptions(new URL('https://evil.example/')).detail).not.toContain('not secure');
  });

  // Breaks: a warning that cannot be shown (window torn down) opens the link
  // anyway, or the rejection escapes to the caller.
  it('opens nothing when the warning cannot be shown', async () => {
    const { gate, openExternal, showWarning } = harness();
    showWarning.mockRejectedValueOnce(new Error('Object has been destroyed'));
    await expect(gate.open('https://evil.example/', WINDOW)).resolves.toBe('failed');
    expect(openExternal).not.toHaveBeenCalled();
    // And the window is free for the next one.
    await expect(gate.open('https://evil.example/', WINDOW)).resolves.toBe('cancelled');
  });

  // Breaks: the OS refusing to open the link rejects into the caller (an IPC
  // handler, a navigation guard) instead of being answered.
  it('answers failed when the OS cannot open the link', async () => {
    const { gate, openExternal } = harness();
    openExternal.mockRejectedValueOnce(new Error('No application knows how to open the URL'));
    await expect(gate.open('https://sarv.com/', WINDOW)).resolves.toBe('failed');
  });
});

describe('"Don\'t ask again"', () => {
  // Breaks: ticking the box does not stick, so the same site asks every time.
  // Changed deliberately (CASA 5.1.2 review, 2026-12): this used to open
  // `http://news.example:8080/` without asking too; a remembered host now
  // covers https on the default port only (see the next block).
  it('remembers the host, and the next https link to it opens without asking', async () => {
    const { gate, store, openExternal, showWarning, answer } = harness();
    answer(OPEN_BUTTON, true);
    await expect(gate.open('https://News.Example/today', WINDOW)).resolves.toBe('opened');
    expect(store.hosts()).toEqual(['news.example']);

    await expect(gate.open('https://news.example/tomorrow?x=1', WINDOW)).resolves.toBe('opened');
    await expect(gate.open('https://news.example:443/explicit-default-port', WINDOW)).resolves.toBe('opened');
    expect(showWarning).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledTimes(3);
  });

  // CASA 5.1.2 (independent review, 2026-12): a remembered host opened without
  // asking on ANY scheme and port, so one tick on https://site also trusted
  // plain http to it (readable and changeable on the way) and every other
  // service on that machine. Breaks if an http link or another port of a
  // remembered host opens without the warning.
  it('honours a remembered host only over https on the default port', async () => {
    const { gate, openExternal, showWarning } = harness({ hosts: ['news.example'] });
    for (const url of ['http://news.example/', 'http://news.example:80/', 'https://news.example:8443/', 'http://news.example:443/', 'https://news.example:80/']) {
      await expect(gate.open(url, WINDOW), url).resolves.toBe('cancelled');
    }
    expect(showWarning).toHaveBeenCalledTimes(5);
    expect(openExternal).not.toHaveBeenCalled();
    // An entry stored before this change (a bare hostname) still opens https.
    await expect(gate.open('https://news.example/still-trusted', WINDOW)).resolves.toBe('opened');
    expect(showWarning).toHaveBeenCalledTimes(5);
  });

  // Breaks: the warning for an http link or another port offers "Don't ask
  // again", which would then trust a different link (https, default port)
  // than the one on screen; or the https warning loses its checkbox.
  it('offers the checkbox only for https on the default port', () => {
    for (const url of ['http://news.example/', 'https://news.example:8443/', 'http://news.example:8080/']) {
      const options = linkWarningOptions(new URL(url));
      expect(options.checkboxLabel, url).toBeUndefined();
      expect(options.checkboxChecked, url).toBeUndefined();
      expect(options.defaultId, url).toBe(CANCEL_BUTTON);
    }
    for (const url of ['https://news.example/', 'https://news.example:443/']) {
      expect(linkWarningOptions(new URL(url)).checkboxLabel, url).toBe("Don't ask again for news.example");
    }
  });

  // Breaks: a link to an unusual port looks like any other link of that site,
  // so the user cannot tell why a remembered site asked.
  it('says a link to another port always asks', () => {
    expect(linkWarningOptions(new URL('https://news.example:8443/a')).detail).toBe(
      "news.example\n\nhttps://news.example:8443/a\n\nThis link goes to port 8443, not the site's usual one, so it always asks.",
    );
    expect(linkWarningOptions(new URL('http://news.example:8080/')).detail).toBe(
      "news.example\n\nhttp://news.example:8080/\n\nThis link is not secure (http).\n\nThis link goes to port 8080, not the site's usual one, so it always asks.",
    );
    expect(linkWarningOptions(new URL('https://news.example:443/')).detail).not.toContain('port');
  });

  // Breaks: a dialog that answers "checked" for an http link or another port
  // writes the host down, so the https site opens without asking afterwards.
  it('never remembers a host from an http link or another port, whatever the dialog answered', async () => {
    const { gate, store, openExternal, answer } = harness();
    answer(OPEN_BUTTON, true);
    await expect(gate.open('http://news.example/', WINDOW)).resolves.toBe('opened');
    answer(OPEN_BUTTON, true);
    await expect(gate.open('https://news.example:8443/', WINDOW)).resolves.toBe('opened');
    expect(store.write).not.toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledTimes(2);
    expect(logs.containing('opened=true, remembered=false, forwarder=false')).toHaveLength(2);
  });

  // Breaks: a remembered host also trusts its subdomains, its parent, or a
  // host that merely ends with it.
  it('matches the exact hostname only', async () => {
    const { gate, showWarning } = harness({ hosts: ['news.example'] });
    for (const url of ['https://evil.news.example/', 'https://example/', 'https://badnews.example/', 'https://news.example.evil.example/', 'https://news.example./']) {
      await expect(gate.open(url, WINDOW)).resolves.toBe('cancelled');
    }
    expect(showWarning).toHaveBeenCalledTimes(5);
  });

  // Breaks: Cancel with the box ticked remembers the site anyway.
  it('remembers nothing when the user ticks the box and cancels', async () => {
    const { gate, store, answer } = harness();
    answer(CANCEL_BUTTON, true);
    await gate.open('https://evil.example/', WINDOW);
    expect(store.write).not.toHaveBeenCalled();
  });

  // THE fail-closed rule: an unreadable list is not an empty one, and "trusted"
  // is the wrong answer for both. Breaks: a damaged store opens links silently.
  it('asks when the store cannot be read', async () => {
    const { gate, showWarning } = harness({ hosts: ['news.example'], unreadable: true });
    await expect(gate.open('https://news.example/', WINDOW)).resolves.toBe('cancelled');
    expect(showWarning).toHaveBeenCalledOnce();
  });

  // Breaks: remembering over a list that could not be read writes [host] and
  // forgets every other site the user chose.
  it('does not overwrite a list it could not read, and still opens the link', async () => {
    const { gate, store, answer } = harness({ hosts: ['a.example'] });
    store.breakReads(true);
    answer(OPEN_BUTTON, true);
    await expect(gate.open('https://b.example/', WINDOW)).resolves.toBe('opened');
    expect(store.write).not.toHaveBeenCalled();
    store.breakReads(false);
    expect(store.hosts()).toEqual(['a.example']);
  });

  // Breaks: a failed write rejects into the caller, or stops the link opening.
  it('still opens the link when the site cannot be written down', async () => {
    const { gate, store, openExternal, answer } = harness();
    vi.mocked(store.write).mockImplementationOnce(() => { throw new Error('SQLITE_FULL'); });
    answer(OPEN_BUTTON, true);
    await expect(gate.open('https://b.example/', WINDOW)).resolves.toBe('opened');
    expect(openExternal).toHaveBeenCalledOnce();
  });

  // Breaks: the log says a site was remembered when it was not (the tick was
  // logged, not the outcome), so a "why does it still ask?" report is misread.
  it('logs remembered=true only when the host is in the list afterwards', async () => {
    const { gate, store, answer } = harness();
    answer(OPEN_BUTTON, true);
    await gate.open('https://saved.example/', WINDOW);
    // A write that throws.
    vi.mocked(store.write).mockImplementationOnce(() => { throw new Error('SQLITE_FULL'); });
    answer(OPEN_BUTTON, true);
    await gate.open('https://thrown.example/', WINDOW);
    // A write that silently does nothing (the core-DB write swallows its errors).
    vi.mocked(store.write).mockImplementationOnce(() => {});
    answer(OPEN_BUTTON, true);
    await gate.open('https://lost.example/', WINDOW);
    // A list that cannot be read at all.
    store.breakReads(true);
    answer(OPEN_BUTTON, true);
    await gate.open('https://unread.example/', WINDOW);
    store.breakReads(false);

    expect(store.hosts()).toEqual(['saved.example']);
    expect(logs.containing('opened=true, remembered=true, forwarder=false')).toHaveLength(1);
    expect(logs.containing('opened=true, remembered=false, forwarder=false')).toHaveLength(3);
  });

  // Breaks: the list grows without bound, or the cap drops the NEWEST site.
  it('keeps the newest 500 hosts, dropping the oldest', async () => {
    const full = Array.from({ length: MAX_REMEMBERED_HOSTS }, (_, i) => `site-${i}.example`);
    const { gate, store, answer } = harness({ hosts: full });
    answer(OPEN_BUTTON, true);
    await gate.open('https://newest.example/', WINDOW);
    expect(store.hosts()).toHaveLength(MAX_REMEMBERED_HOSTS);
    expect(store.hosts()[0]).toBe('site-1.example');
    expect(store.hosts().at(-1)).toBe('newest.example');
  });

  // Breaks: the count or "Forget all" lies about the list.
  it('counts the remembered hosts and forgets them all', async () => {
    const { gate, showWarning } = harness({ hosts: ['a.example', 'b.example'] });
    expect(gate.rememberedHostCount()).toBe(2);
    gate.forgetRememberedHosts();
    expect(gate.rememberedHostCount()).toBe(0);
    await gate.open('https://a.example/', WINDOW);
    expect(showWarning).toHaveBeenCalledOnce();
  });
});

describe('link forwarders (Safe Links, redirects, Translate, shorteners, click trackers)', () => {
  const SAFE_LINK = `https://nam02.safelinks.protection.outlook.com/?url=${encodeURIComponent('https://evil.example/login')}&data=05`;

  // THE regression: one tick on a Safe Links link (every link in a protected
  // tenant's mail) would turn the warning off for all mail.
  it('offers no "Don\'t ask again" for a forwarder', () => {
    for (const url of [
      SAFE_LINK,
      'https://www.google.com/url?q=https://evil.example/',
      'https://translate.google.com/?sl=auto&tl=en&text=hello',
      'https://t.co/AbCdEf',
      'https://lnkd.in/x',
      'https://brand.us1.list-manage.com/track/click?u=1',
    ]) {
      const options = linkWarningOptions(new URL(url));
      expect(options.checkboxLabel, url).toBeUndefined();
      expect(options.checkboxChecked, url).toBeUndefined();
      expect(options.detail, url).toContain('This site forwards links to other sites, so its links always ask.');
      expect(options.defaultId, url).toBe(CANCEL_BUTTON);
    }
  });

  // Breaks: the warning names only the wrapper, so every Safe Links link
  // looks the same and the user cannot see where it goes.
  it('names where a forwarder goes on to, on its own line under the host', () => {
    const lines = linkWarningOptions(new URL(SAFE_LINK)).detail!.split('\n');
    expect(lines[0]).toBe('nam02.safelinks.protection.outlook.com');
    expect(lines[1]).toBe('It goes on to: evil.example');
    expect(lines[2]).toBe('');
    expect(lines[3]).toBe(SAFE_LINK);
  });

  // Breaks: a look-alike destination behind a wrapper is named as the brand.
  it('names the destination in punycode', () => {
    const wrapped = `https://www.google.com/url?q=${encodeURIComponent('https://pаypal.com/')}`;
    expect(linkWarningOptions(new URL(wrapped)).detail!.split('\n')[1]).toBe('It goes on to: xn--pypal-4ve.com');
  });

  // Breaks: a shortener whose destination only its server knows gets an
  // invented "goes on to" line, or an ordinary link gets the forwarder note.
  it('adds no destination line when the link does not say, and no forwarder note to other links', () => {
    expect(linkWarningOptions(new URL('https://t.co/AbCdEf')).detail).not.toContain('It goes on to');
    const plain = linkWarningOptions(new URL('https://shop.example/r?url=https://evil.example/'));
    expect(plain.detail).not.toContain('It goes on to');
    expect(plain.detail).not.toContain('forwards links');
    expect(plain.checkboxLabel).toBe("Don't ask again for shop.example");
  });

  // Breaks: a forwarder host that got into the list (an older build, a planted
  // entry) still opens every link behind it without asking.
  it('never honours a remembered forwarder', async () => {
    const { gate, showWarning, openExternal } = harness({ hosts: ['nam02.safelinks.protection.outlook.com', 't.co', 'www.google.com'] });
    await expect(gate.open(SAFE_LINK, WINDOW)).resolves.toBe('cancelled');
    await expect(gate.open('https://t.co/AbCdEf', WINDOW)).resolves.toBe('cancelled');
    await expect(gate.open('https://www.google.com/url?q=https://evil.example/', WINDOW)).resolves.toBe('cancelled');
    expect(showWarning).toHaveBeenCalledTimes(3);
    expect(openExternal).not.toHaveBeenCalled();
    // An ordinary page on a remembered host that is not a forwarder path still opens.
    await expect(gate.open('https://www.google.com/search?q=x', WINDOW)).resolves.toBe('opened');
  });

  // Breaks: a dialog that answers "checked" anyway writes the forwarder down.
  it('never remembers a forwarder, whatever the dialog answered', async () => {
    const { gate, store, openExternal, answer } = harness();
    answer(OPEN_BUTTON, true);
    await expect(gate.open(SAFE_LINK, WINDOW)).resolves.toBe('opened');
    expect(store.write).not.toHaveBeenCalled();
    // What opens is the link that was clicked, never the unwrapped destination.
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(SAFE_LINK);
  });
});

// CASA 5.1.2 (independent review, 2026-12): bit.ly, tinyurl.com and the
// other public shorteners were not forwarders, so their warning offered "Don't
// ask again" and one tick trusted every site anybody ever shortened there.
// Breaks if a shortener family gets the checkbox back, or a remembered entry
// for one (an older build's) opens its links without asking.
describe('URL shorteners', () => {
  const SHORT_LINKS = [
    // Public shorteners anybody can use.
    'https://bit.ly/3AbCdEf',
    'https://bitly.com/3AbCdEf',
    'https://tinyurl.com/yc8x4abc',
    'https://is.gd/AbCdEf',
    'https://v.gd/AbCdEf',
    'https://cutt.ly/AbCdEf',
    'https://t.ly/AbCd',
    'https://shorturl.at/AbCdE',
    'https://rb.gy/abc123',
    'https://rebrand.ly/abc123',
    'https://tiny.cc/abc123',
    'https://s.id/abc123',
    // The posting tools'.
    'https://ow.ly/AbCd50Xyz',
    'https://buff.ly/3AbCdEf',
    // Google's retired one and Microsoft's redirector.
    'https://goo.gl/AbCdEf',
    'https://aka.ms/AbCdEf',
  ];

  it.each(SHORT_LINKS)('offers no "Don\'t ask again" for %s, and says why it always asks', (url) => {
    const options = linkWarningOptions(new URL(url));
    expect(options.checkboxLabel).toBeUndefined();
    expect(options.detail).toContain('This site forwards links to other sites, so its links always ask.');
    expect(options.detail).not.toContain('It goes on to');
  });

  it.each(SHORT_LINKS)('never honours a remembered entry for %s, nor writes one', async (url) => {
    const { gate, store, showWarning, openExternal, answer } = harness({ hosts: [new URL(url).hostname] });
    await expect(gate.open(url, WINDOW)).resolves.toBe('cancelled');
    expect(showWarning).toHaveBeenCalledOnce();
    expect(openExternal).not.toHaveBeenCalled();

    answer(OPEN_BUTTON, true);
    await expect(gate.open(url, WINDOW)).resolves.toBe('opened');
    expect(store.write).not.toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
  });
});

describe('app-built addresses (the Translate menu item)', () => {
  // Breaks: the app's own Translate command shows the "untrusted link" warning
  // (translate.google.com is a forwarder, so it could never be silenced).
  it('opens an address main built without a warning, even while one is open', async () => {
    const { gate, openExternal, showWarning } = harness();
    showWarning.mockImplementationOnce(() => new Promise<Answer>(() => {}));
    void gate.open('https://evil.example/', WINDOW);

    const url = new URL('https://translate.google.com/?sl=auto&tl=en&text=hello');
    await expect(gate.openAppBuilt(url)).resolves.toBe('opened');
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(url.href);
    expect(showWarning).toHaveBeenCalledOnce();
  });

  // Breaks: the app-built path hands a file:, custom-protocol or non-URL value to the OS.
  it('still refuses anything but http, https and mailto', async () => {
    const { gate, openExternal } = harness();
    await expect(gate.openAppBuilt(new URL('file:///etc/passwd'))).resolves.toBe('refused');
    await expect(gate.openAppBuilt('https://evil.example/' as unknown as URL)).resolves.toBe('refused');
    expect(openExternal).not.toHaveBeenCalled();
    expect(logs.containing('Refused an app-built link with an unsupported scheme: file:')).toHaveLength(1);
  });

  // Breaks: the OS failing to open it rejects into the IPC handler.
  it('answers failed when the OS cannot open it', async () => {
    const { gate, openExternal } = harness();
    openExternal.mockRejectedValueOnce(new Error('no browser'));
    await expect(gate.openAppBuilt(new URL('https://translate.google.com/'))).resolves.toBe('failed');
  });

  // The app wiring: the exported entry point reaches the OS with no dialog.
  it('is wired to the OS without the dialog', async () => {
    await expect(openAppBuiltUrl(new URL('https://translate.google.com/?sl=auto&tl=en&text=x'))).resolves.toBe('opened');
    expect(h.openExternal).toHaveBeenCalledWith('https://translate.google.com/?sl=auto&tl=en&text=x');
    expect(h.showMessageBox).not.toHaveBeenCalled();
  });
});

describe('one warning at a time per window', () => {
  // Breaks: a frame firing navigations stacks one warning per request, or a
  // request in another window waits on this one.
  it('drops further requests in the same window while one is open, and counts them', async () => {
    const { gate, showWarning, openExternal } = harness();
    let answerFirst!: (answer: Answer) => void;
    showWarning.mockImplementationOnce(() => new Promise<Answer>((resolve) => { answerFirst = resolve; }));
    const first = gate.open('https://evil.example/1', WINDOW);

    await expect(gate.open('https://evil.example/2', WINDOW)).resolves.toBe('busy');
    await expect(gate.open('https://sarv.com/', WINDOW)).resolves.toBe('busy');
    await expect(gate.open('mailto:x@evil.example', WINDOW)).resolves.toBe('busy');
    // Another window has its own warning.
    await expect(gate.open('https://evil.example/3', { id: 'other' })).resolves.toBe('cancelled');
    expect(showWarning).toHaveBeenCalledTimes(2);

    answerFirst({ response: OPEN_BUTTON, checkboxChecked: false });
    await expect(first).resolves.toBe('opened');
    expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://evil.example/1');
    expect(logs.containing('Dropped 3 more link request(s) while a warning was open')).toHaveLength(1);

    // The window is free again.
    await expect(gate.open('https://evil.example/4', WINDOW)).resolves.toBe('cancelled');
  });

  // Breaks: requests with no window bypass the one-at-a-time rule.
  it('treats requests with no window as one window', async () => {
    const { gate, showWarning } = harness();
    showWarning.mockImplementationOnce(() => new Promise<Answer>(() => {}));
    void gate.open('https://evil.example/1', null);
    await expect(gate.open('https://evil.example/2', null)).resolves.toBe('busy');
  });
});

describe('the app wiring (Electron dialog, shell, core DB)', () => {
  const win = (destroyed = false) => ({ isDestroyed: () => destroyed }) as unknown as Electron.BrowserWindow;

  // Breaks: the warning is not modal to the window that asked, or a torn-down
  // window crashes the dialog call.
  it('attaches the warning to a live window, and shows it unattached otherwise', async () => {
    const live = win();
    await openExternalUrl('https://evil.example/', live);
    await openExternalUrl('https://evil.example/', win(true));
    await openExternalUrl('https://evil.example/', null);
    expect(h.showMessageBox.mock.calls[0][0]).toBe(live);
    expect(h.showMessageBox.mock.calls[0][1]).toMatchObject({ type: 'warning' });
    expect(h.showMessageBox.mock.calls[1]).toHaveLength(1);
    expect(h.showMessageBox.mock.calls[2]).toHaveLength(1);
    expect(h.openExternal).not.toHaveBeenCalled();
  });

  // Breaks: a remembered site is not kept in the core DB (lost on restart), or
  // the count/forget IPC reads another store than the gate.
  it('keeps remembered sites in the core DB, counts and forgets them', async () => {
    h.showMessageBox.mockResolvedValueOnce({ response: OPEN_BUTTON, checkboxChecked: true });
    await expect(openExternalUrl('https://news.example/', win())).resolves.toBe('opened');
    expect(JSON.parse(coreDb.blobs.get(REMEMBERED_HOSTS_BLOB_KEY)!.toString('utf8'))).toEqual({ hosts: ['news.example'] });
    expect(rememberedLinkHostCount()).toBe(1);

    await expect(openExternalUrl('https://news.example/again', win())).resolves.toBe('opened');
    expect(h.showMessageBox).toHaveBeenCalledOnce();
    expect(h.openExternal).toHaveBeenCalledTimes(2);

    forgetRememberedLinkHosts();
    expect(coreDb.blobs.has(REMEMBERED_HOSTS_BLOB_KEY)).toBe(false);
    expect(rememberedLinkHostCount()).toBe(0);
  });

  // Fail closed against the real store: an unreadable core DB asks, and the
  // count throws rather than answering 0.
  it('asks when the core DB cannot be read, and does not report an empty list', async () => {
    coreDb.blobs.set(REMEMBERED_HOSTS_BLOB_KEY, Buffer.from(JSON.stringify({ hosts: ['news.example'] })));
    coreDb.fail.add('blob-read');
    await expect(openExternalUrl('https://news.example/', win())).resolves.toBe('cancelled');
    expect(h.showMessageBox).toHaveBeenCalledOnce();
    expect(() => rememberedLinkHostCount()).toThrow();
  });

  // Breaks: a damaged value reads as "no sites" and the next remember
  // overwrites it, or it reads as trusted.
  it('treats a damaged value as unreadable, and never overwrites it', async () => {
    coreDb.blobs.set(REMEMBERED_HOSTS_BLOB_KEY, Buffer.from('{"hosts": "news.example"'));
    expect(() => coreDbRememberedHostStore.read()).toThrow();
    coreDb.blobs.set(REMEMBERED_HOSTS_BLOB_KEY, Buffer.from('{"hosts": "news.example"}'));
    expect(() => coreDbRememberedHostStore.read()).toThrow();

    h.showMessageBox.mockResolvedValueOnce({ response: OPEN_BUTTON, checkboxChecked: true });
    await expect(openExternalUrl('https://other.example/', win())).resolves.toBe('opened');
    expect(coreDb.blobs.get(REMEMBERED_HOSTS_BLOB_KEY)!.toString('utf8')).toBe('{"hosts": "news.example"}');

    // "Forget all" is how a damaged list is cleared.
    forgetRememberedLinkHosts();
    expect(coreDbRememberedHostStore.read()).toEqual([]);
  });

  // Breaks: an entry that is not a parsed hostname (planted, or left by an
  // older shape) is trusted.
  it('drops stored entries that are not lower-case hostnames', () => {
    coreDb.blobs.set(REMEMBERED_HOSTS_BLOB_KEY, Buffer.from(JSON.stringify({ hosts: ['ok.example', 'Upper.Example', 'has space', '', 7, null] })));
    expect(coreDbRememberedHostStore.read()).toEqual(['ok.example']);
  });

  // Breaks: the warning attaches to no window for an IPC request, or a gone
  // sender throws inside the handler.
  it('finds the window an IPC request came from', () => {
    const window = win();
    h.fromWebContents.mockReturnValueOnce(window);
    expect(windowOfSender({ sender: {} as Electron.WebContents })).toBe(window);
    expect(windowOfSender(null)).toBeNull();
    expect(windowOfSender({})).toBeNull();
    h.fromWebContents.mockImplementationOnce(() => { throw new Error('Object has been destroyed'); });
    expect(windowOfSender({ sender: {} as Electron.WebContents })).toBeNull();
  });
});

describe('what reaches the log', () => {
  // Breaks: the address, its host or its path — the mail's — is written to
  // app.log by any outcome of the gate.
  it('never writes the URL, its host or its path', async () => {
    const SENTINEL_HOST = 'sentinel-host.example';
    const { gate, store, openExternal, showWarning, answer } = harness();
    await gate.open('file:///Users/SENTINEL-user/Payslip-SENTINEL.pdf', WINDOW);
    answer(CANCEL_BUTTON);
    await gate.open(`https://${SENTINEL_HOST}/SENTINEL-path?q=SENTINEL`, WINDOW);
    answer(OPEN_BUTTON, true);
    await gate.open(`http://${SENTINEL_HOST}/SENTINEL-path`, WINDOW);
    store.breakReads(true);
    answer(OPEN_BUTTON, true);
    await gate.open(`https://other-${SENTINEL_HOST}/SENTINEL`, WINDOW);
    store.breakReads(false);
    // The http link above is not remembered (CASA 5.1.2 review), so this one
    // asks too; Open, then the OS fails with an error naming the address.
    answer(OPEN_BUTTON);
    openExternal.mockRejectedValueOnce(new Error(`Failed to open https://${SENTINEL_HOST}/SENTINEL`));
    await gate.open(`https://${SENTINEL_HOST}/SENTINEL-again`, WINDOW);
    showWarning.mockRejectedValueOnce(new Error(`dialog for https://x-${SENTINEL_HOST}/SENTINEL failed`));
    await gate.open(`https://x-${SENTINEL_HOST}/SENTINEL`, WINDOW);
    let release!: (answer: Answer) => void;
    showWarning.mockImplementationOnce(() => new Promise<Answer>((resolve) => { release = resolve; }));
    const pending = gate.open(`https://y-${SENTINEL_HOST}/SENTINEL`, WINDOW);
    await gate.open(`https://z-${SENTINEL_HOST}/SENTINEL`, WINDOW);
    release({ response: CANCEL_BUTTON, checkboxChecked: false });
    await pending;
    // A forwarder whose destination is the sentinel: shown in the dialog, never logged.
    answer(OPEN_BUTTON, true);
    await gate.open(`https://nam02.safelinks.protection.outlook.com/?url=${encodeURIComponent(`https://${SENTINEL_HOST}/SENTINEL`)}`, WINDOW);

    expect(logs.lines.length).toBeGreaterThan(0);
    expect(logs.containing('SENTINEL')).toEqual([]);
    expect(logs.containing('sentinel-host')).toEqual([]);
    expect(logs.containing('safelinks')).toEqual([]);
    // What a line may say: the scheme, booleans and counts.
    expect(logs.containing('Refused a link with an unsupported scheme: file:')).toHaveLength(1);
    expect(logs.containing('Warned before a https: link: opened=false, remembered=false, forwarder=false')).toHaveLength(2);
    // Changed deliberately (CASA 5.1.2 review): an http link is never
    // remembered, so this ticked one now logs remembered=false.
    expect(logs.containing('Warned before a http: link: opened=true, remembered=false, forwarder=false')).toHaveLength(1);
    // Ticked, but the list could not be read, so nothing was saved; and the
    // link the OS then failed to open.
    expect(logs.containing('Warned before a https: link: opened=true, remembered=false, forwarder=false')).toHaveLength(2);
    expect(logs.containing('The browser could not open a https: link')).toHaveLength(1);
    expect(logs.containing('Warned before a https: link: opened=true, remembered=false, forwarder=true')).toHaveLength(1);
  });
});
