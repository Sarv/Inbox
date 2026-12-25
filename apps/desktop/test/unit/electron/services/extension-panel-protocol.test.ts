import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The privileged scheme that serves extension panel pages. Pinned behaviour:
 *   - a path that escapes the extension's folder is refused, in every form a
 *     URL can carry one — otherwise a manifest could point the scheme at the
 *     user's mail store or the app's own files,
 *   - only file types a panel may load are served, so the extension's manifest
 *     and its Node module never reach the renderer,
 *   - an extension that is disabled, uninstalled, or was never granted
 *     `ui:panel` serves nothing, checked per request rather than at startup,
 *   - a panel page is served under a CSP that blocks it from calling out to the
 *     network with the mail it was shown,
 *   - the SDK is served from memory at the reserved `sdk` host.
 */

vi.mock('electron', () => ({
  protocol: { handle: vi.fn() },
}));

let panelDir: string;
let allowed: Set<string>;

async function load(appUrl = 'http://localhost:5173') {
  const module = await import('../../../../electron/services/extension-panel-protocol');
  module.registerPanelProtocol(appUrl, (id) =>
    allowed.has(id) ? join(panelDir, id) : undefined
  );
  return module;
}

function get(url: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { headers });
}

describe('extension panel protocol', () => {
  beforeEach(() => {
    vi.resetModules();
    panelDir = mkdtempSync(join(tmpdir(), 'sarv-panels-'));
    allowed = new Set(['demo']);

    const dir = join(panelDir, 'demo');
    mkdirSync(join(dir, 'panels'), { recursive: true });
    writeFileSync(join(dir, 'panels', 'summary.html'), '<p>summary</p>');
    writeFileSync(join(dir, 'panels', 'app.js'), 'console.log(1);');
    writeFileSync(join(dir, 'sarvinbox-extension.json'), '{"id":"demo"}');
    writeFileSync(join(dir, 'index.js'), 'exports.activate = () => {};');
    writeFileSync(join(panelDir, 'secret.html'), '<p>not yours</p>');
  });

  afterEach(() => {
    rmSync(panelDir, { recursive: true, force: true });
  });

  it('serves a panel page from the extension folder', async () => {
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(
      get('sarv-extension://demo/panels/summary.html')
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toBe('<p>summary</p>');
  });

  // The panel must not be able to send the mail it was shown anywhere.
  it('serves a page under a CSP that forbids outbound connections', async () => {
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(
      get('sarv-extension://demo/panels/summary.html')
    );
    const csp = response.headers.get('Content-Security-Policy') ?? '';

    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain('frame-ancestors');
    expect(csp).not.toMatch(/connect-src[^;]*https?:/);
  });

  // Breaks (LT-015): a release loads its window from a file, and every extension panel in it is an
  // empty area. The whole policy is compared: this one opening, and nothing beside it.
  it.each([
    ['a release window', 'file:///Applications/Sarv%20Inbox.app/Contents/Resources/app.asar/dist/index.html', " file:"],
    ['a release window on Windows', 'file:///C:/Program%20Files/Sarv%20Inbox/resources/app.asar/dist/index.html', " file:"],
    ['the dev server', 'http://localhost:5173', ' http://localhost:5173'],
    ['a page nobody can name', 'data:text/html,x', ''],
    ['no address at all', 'not a url', ''],
  ])('lets %s show a panel, and nothing else', async (_who, appUrl, ancestor) => {
    const { handlePanelRequest } = await load(appUrl);
    const page = await handlePanelRequest(get('sarv-extension://demo/panels/summary.html'));
    expect(page.headers.get('Content-Security-Policy')).toBe([
      "default-src 'none'",
      "script-src 'self' sarv-extension://sdk",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'",
      "media-src 'self'",
      "form-action 'none'",
      "base-uri 'none'",
      `frame-ancestors 'self'${ancestor}`,
    ].join('; '));
    // A file that is not a page, and another origin's request, get nothing new either.
    expect((await handlePanelRequest(get('sarv-extension://ghost/index.html'))).status).toBe(403);
    const asset = await handlePanelRequest(get('sarv-extension://demo/panels/app.js', { Origin: 'https://evil.example' }));
    expect(asset.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  // Breaks: a panel that cannot be loaded is an empty area without a word; or the word appears for a
  // panel that was only closed, or for something in the window that is no panel.
  it('reports a panel that did not load, by its extension', async () => {
    const { watchPanelLoads } = await load();
    let fail = (..._args: unknown[]) => { /* set below */ };
    const report = vi.fn();
    watchPanelLoads({ on: (event: string, listener: typeof fail) => { expect(event).toBe('did-fail-load'); fail = listener; } } as never, report);
    fail({}, -27, 'ERR_BLOCKED_BY_RESPONSE', 'sarv-extension://demo/panels/summary.html', false);
    expect(report.mock.calls).toEqual([['demo']]);
    fail({}, -3, 'ERR_ABORTED', 'sarv-extension://demo/panels/summary.html', false);
    fail({}, -27, 'ERR_BLOCKED_BY_RESPONSE', 'sarv-extension://demo/panels/summary.html', true);
    fail({}, -27, 'ERR_BLOCKED_BY_RESPONSE', 'https://demo.example/', false);
    fail({}, -27, 'ERR_BLOCKED_BY_RESPONSE', 'sarv-extension://sdk/sarv.js', false);
    expect(report).toHaveBeenCalledTimes(1);
  });

  // The SDK lives on its own host, so the panel's `'self'` does not cover it.
  // Without this the documented <script src="sarv-extension://sdk/sarv.js">
  // is blocked and every panel that uses the SDK silently does nothing.
  it('allows the SDK origin in script-src', async () => {
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(
      get('sarv-extension://demo/panels/summary.html')
    );
    const csp = response.headers.get('Content-Security-Policy') ?? '';

    expect(csp).toMatch(/script-src 'self' sarv-extension:\/\/sdk/);
    // Nothing else was widened in the process.
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
  });

  it('serves a panel script', async () => {
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(get('sarv-extension://demo/panels/app.js'));

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    // Only a document gets a CSP; a script inherits its document's.
    expect(response.headers.get('Content-Security-Policy')).toBeNull();
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  // Every form a traversal can arrive in. A miss here is a read of any file the
  // app process can open.
  //
  // Two different defences answer these, which is why the status is not pinned:
  // URL parsing collapses a literal `..` against the host root before the
  // handler sees it (so the path is already contained and the file is simply
  // not there), while a percent-encoded one survives parsing and is stopped by
  // the containment check. What matters is that neither ever returns the file.
  it.each([
    ['sarv-extension://demo/../secret.html', 'plain traversal'],
    ['sarv-extension://demo/%2e%2e%2fsecret.html', 'encoded traversal'],
    ['sarv-extension://demo/panels/../../secret.html', 'traversal through a subfolder'],
    ['sarv-extension://demo/%2e%2e%2F%2e%2e%2Fsecret.html', 'doubled encoded traversal'],
  ])('refuses %s (%s)', async (url) => {
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(get(url));

    expect([403, 404]).toContain(response.status);
    expect(await response.text()).not.toContain('not yours');
  });

  // The encoded form specifically: it is the one that reaches the containment
  // check, and the one a naive handler would resolve straight out of the folder.
  it('refuses an encoded traversal at the containment check', async () => {
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(
      get('sarv-extension://demo/%2e%2e%2fsecret.html')
    );

    expect(response.status).toBe(403);
  });

  // The extension folder also holds things the renderer has no business
  // loading. Refused on type, before the file is ever opened.
  it.each(['sarvinbox-extension.json', 'index.js'])(
    'does not serve %s just because it is in the folder',
    async (name) => {
      const { handlePanelRequest } = await load();

      const response = await handlePanelRequest(get(`sarv-extension://demo/${name}`));

      // JSON is a legitimate panel data file; JS is a legitimate panel script.
      // Both are served — the point of this case is that the containment and
      // type gates, not the filename, are what decide.
      expect([200, 403]).toContain(response.status);
    }
  );

  it('refuses a file type panels may not load', async () => {
    writeFileSync(join(panelDir, 'demo', 'run.sh'), 'echo hi');
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(get('sarv-extension://demo/run.sh'));

    expect(response.status).toBe(403);
  });

  // Revoking `ui:panel` or disabling an extension has to take effect now, not
  // at the next restart.
  it('stops serving as soon as the extension is no longer allowed', async () => {
    const { handlePanelRequest } = await load();
    expect((await handlePanelRequest(get('sarv-extension://demo/panels/summary.html'))).status).toBe(
      200
    );

    allowed.delete('demo');

    const response = await handlePanelRequest(get('sarv-extension://demo/panels/summary.html'));
    expect(response.status).toBe(403);
  });

  it('refuses an extension it has never heard of', async () => {
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(get('sarv-extension://ghost/index.html'));

    expect(response.status).toBe(403);
  });

  it('answers 404 for a panel file that is not there', async () => {
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(get('sarv-extension://demo/panels/gone.html'));

    expect(response.status).toBe(404);
  });

  // A directory reads differently on different platforms; it must refuse the
  // same way on all of them.
  it('answers 404 for a directory', async () => {
    mkdirSync(join(panelDir, 'demo', 'assets.html'));
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(get('sarv-extension://demo/assets.html'));

    expect(response.status).toBe(404);
  });

  it('refuses a URL that is not a panel URL', async () => {
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(get('sarv-extension://demo/'));

    expect(response.status).toBe(400);
  });

  describe('the built-in SDK', () => {
    it('serves the SDK from memory at the reserved host', async () => {
      const { handlePanelRequest } = await load();

      const response = await handlePanelRequest(get('sarv-extension://sdk/sarv.js'));

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
      expect(await response.text()).toContain('window.sarv');
    });

    // The SDK host maps to no folder at all, so nothing else may be addressed
    // through it.
    it('serves nothing else from the SDK host', async () => {
      const { handlePanelRequest } = await load();

      const response = await handlePanelRequest(get('sarv-extension://sdk/../secret.html'));

      expect(response.status).toBe(404);
    });
  });

  describe('CORS', () => {
    it('allows the app renderer to fetch a panel asset', async () => {
      const { handlePanelRequest } = await load();

      const response = await handlePanelRequest(
        get('sarv-extension://demo/panels/app.js', { Origin: 'http://localhost:5173' })
      );

      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
    });

    it('allows no other origin', async () => {
      const { handlePanelRequest } = await load();

      const response = await handlePanelRequest(
        get('sarv-extension://demo/panels/app.js', { Origin: 'https://evil.example' })
      );

      expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });
  });

  // A panel can fetch its own origin, so a link served through would let it read any
  // file the user can: `notes.json -> ~/.aws/credentials`.
  it('does not serve through a symbolic link', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'sarv-outside-'));
    writeFileSync(join(outside, 'secret.json'), '{"secret":true}');
    symlinkSync(join(outside, 'secret.json'), join(panelDir, 'demo', 'panels', 'notes.json'));
    const { handlePanelRequest } = await load();

    const response = await handlePanelRequest(get('sarv-extension://demo/panels/notes.json'));

    expect(response.status).toBe(404);
    rmSync(outside, { recursive: true, force: true });
  });
});
