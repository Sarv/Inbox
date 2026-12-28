import { describe, expect, it } from 'vitest';

import { PANEL_SCHEME } from '../../../../../packages/core/src/extensions/panel-assets';
import { checkAIEndpoint, isLocalAIEndpoint } from '../../../../../packages/core/src/utils/ai-provider-auth';
import { ATTACHMENT_SCHEME } from '../../../../../packages/core/src/utils/attachment-kind';
import { APP_CSP_DIRECTIVES, APP_IMG_SRC, buildAppCsp, injectCspMeta } from '../../../vite/app-csp';

// Regression, confirmed by experiment in Electron 43: an `<iframe srcdoc>`
// INHERITS the parent document's CSP and its own <meta> policy can only narrow
// that. The email body is exactly such a frame, so while this document said
// `img-src 'self' data: blob:` NO remote image in ANY email could load in a
// packaged build — and "Load images" was a button that did nothing, with no
// error anywhere. It reproduced only in production, because the policy is not
// injected in dev at all. These pin both halves of that.

const directive = (name: string): string =>
  APP_CSP_DIRECTIVES.find((d) => d.startsWith(`${name} `))!;

describe('the app document policy', () => {
  // Breaks: every remote email image goes dark in the packaged app, and nothing
  // the user can click brings it back.
  it('allows remote image sources, which the email iframe narrows for itself', () => {
    expect(APP_IMG_SRC).toContain('https:');
    expect(APP_IMG_SRC).toContain('http:');
    expect(directive('img-src')).toBe(`img-src ${APP_IMG_SRC}`);
    // …and still allows what the app's own chrome and the blocked-images mode use.
    expect(APP_IMG_SRC).toContain("'self'");
    expect(APP_IMG_SRC).toContain('data:');
    expect(APP_IMG_SRC).toContain('blob:');
  });

  // Breaks: widening img-src quietly widens the rest of the policy with it.
  // Remote IMAGES are the concession; remote script/frames/objects are not.
  it('widens nothing but images', () => {
    expect(directive('script-src')).toBe("script-src 'self'");
    expect(directive('default-src')).toBe("default-src 'self'");
    expect(APP_CSP_DIRECTIVES).toContain("object-src 'none'");
    expect(APP_CSP_DIRECTIVES).toContain("base-uri 'self'");
    expect(APP_CSP_DIRECTIVES).toContain("form-action 'none'");
    // No remote scheme reaches a frame, a connection or a media element.
    for (const name of ['frame-src', 'connect-src', 'media-src']) {
      expect(directive(name)).not.toContain('http:');
    }
  });

  // Breaks: an AI address the app accepts is one its page may not call, so the check fails
  // in the released app only ("Could not reach this address"): that was every model server
  // on this computer. Or the page is opened for http, to every port of this computer. What
  // the policy keeps closed goes through main (aiProviderFetch, ai-provider-proxy.ts).
  it.each([
    ['https://api.example/v1', 'the window'],
    ['http://127.0.0.1:1234/v1', 'main'],
    ['http://localhost:11434/v1', 'main'],
    ['http://[::1]:11434/v1', 'main'],
    ['http://models.lan.example/v1', 'nobody'],
  ])('an AI provider at %s is asked by %s', (address, by) => {
    const allowedHere = directive('connect-src').split(' ').includes(new URL(address).protocol);
    expect(allowedHere).toBe(by === 'the window');
    expect(isLocalAIEndpoint(address)).toBe(by === 'main');
    expect(checkAIEndpoint(address).ok).toBe(by !== 'nobody');
    expect(directive('connect-src')).toBe(`connect-src 'self' https: ${ATTACHMENT_SCHEME}:`);
  });

  // Breaks: the in-app attachment viewer renders blank in the PACKAGED app only
  // — a PDF frame, an <img>, an <audio>/<video> and the fetch() a text
  // attachment is read with are four separate directives, and CSP has no
  // wildcard for a custom scheme, so missing one silently kills that kind. Dev
  // injects no policy at all, so none of it can reproduce there.
  it('allows the attachment scheme everywhere the viewer loads from', () => {
    for (const name of ['img-src', 'frame-src', 'media-src', 'connect-src']) {
      expect(directive(name)).toContain(`${ATTACHMENT_SCHEME}:`);
    }
  });

  // Breaks: every extension panel is an empty frame in the PACKAGED app only.
  // A panel is an <iframe> this document embeds, so `frame-src` has to name the
  // scheme; its manifest icon is an <img> the app's own chrome draws, so
  // `img-src` does too. Dev injects no policy, so neither can reproduce there.
  it('allows the panel scheme where the app embeds a panel', () => {
    expect(directive('frame-src')).toContain(`${PANEL_SCHEME}:`);
    expect(directive('img-src')).toContain(`${PANEL_SCHEME}:`);
  });

  // Breaks: a panel page gets its own origin and its own policy from the
  // protocol handler, so the app must NOT open its own connections or media to
  // the scheme on a panel's behalf — that would be the app widening itself for
  // code it doesn't control.
  it('grants the panel scheme nothing beyond embedding', () => {
    for (const name of ['connect-src', 'media-src', 'script-src', 'default-src']) {
      expect(directive(name)).not.toContain(`${PANEL_SCHEME}:`);
    }
  });

  // Breaks: a policy that is syntactically wrong is IGNORED WHOLE by Chromium,
  // so the app ships with no CSP at all and nothing looks different.
  it('serialises as one semicolon-separated header value', () => {
    const csp = buildAppCsp();
    expect(csp.split('; ')).toEqual([...APP_CSP_DIRECTIVES]);
    expect(csp).not.toContain(';;');
    expect(csp.endsWith(';')).toBe(false);
  });
});

describe('injectCspMeta', () => {
  const run = (mode: string) => {
    const plugin = injectCspMeta(mode) as any;
    return plugin.transformIndexHtml.handler('<html><head></head></html>');
  };

  // Breaks: the packaged renderer loads from file:// with no policy at all —
  // no header CSP is possible there, so this <meta> is the only mechanism.
  it('injects the meta tag into a production build', () => {
    const result = run('production');
    expect(result.tags).toHaveLength(1);
    expect(result.tags[0]).toMatchObject({
      tag: 'meta',
      attrs: { 'http-equiv': 'Content-Security-Policy', content: buildAppCsp() },
      injectTo: 'head-prepend',
    });
  });

  // Breaks: dev dies on first paint. Vite HMR and React Refresh need
  // 'unsafe-eval'/'unsafe-inline' and a ws: connection, none of which this
  // policy grants — so dev must get no policy, not a relaxed one.
  it('injects nothing in dev, returning the html untouched', () => {
    const html = '<html><head></head></html>';
    expect(run('development')).toBe(html);
    expect(run('test')).toBe(html);
  });
});
