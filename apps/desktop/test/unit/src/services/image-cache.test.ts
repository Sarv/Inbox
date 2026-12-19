import { afterEach, describe, expect, it, vi } from 'vitest';

import { replyChainBodies } from '../components/email-detail/reply-chain-fixture';

/**
 * Re-filling the inline-image cache from the open thread's bodies.
 *
 * What breaks if this goes red: either the reader walks every body of the
 * thread again each time one of them lands — in a long reply chain every body
 * quotes the whole conversation, images included, so that is a scan and a hash
 * of the same images once per message per arrival (1.5 s of the measured
 * freeze) — or an image the chat view needs is no longer in the cache and
 * renders broken, because a walk was skipped that had to run.
 */

/** A distinct, valid inline image per call. */
let serial = 0;
const image = () => `data:image/png;base64,${btoa(`image-${(serial += 1)}`).replace(/=+$/, '')}`;

/** How many times a body was scanned for inline images. */
function watchWalks() {
  const match = vi.spyOn(String.prototype, 'match');
  return {
    get walks() {
      return match.mock.calls.filter(([pattern]) => pattern instanceof RegExp && pattern.source.includes('data:image')).length;
    },
  };
}

/** The cache as a window starts it: empty, nothing walked, nothing evicted. */
async function freshCache() {
  vi.resetModules();
  return import('../../../../src/services/image-cache');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('populateCacheFromBody', () => {
  // Breaks: every render of the thread walks every body again.
  it('walks a body once, however often it is asked', async () => {
    const { _cacheSize, populateCacheFromBody } = await freshCache();
    const body = `<p>hi</p><img src="${image()}">`;
    const before = _cacheSize();
    const count = watchWalks();

    for (let i = 0; i < 5; i += 1) populateCacheFromBody('walk-once', body);

    expect(count.walks).toBe(1);
    expect(_cacheSize()).toBe(before + 1);
  });

  // Breaks: a body that changed (re-fetched, or arrived after a preview) keeps
  // the old body's images only, and the new ones render broken.
  it('walks again when the message’s body changes', async () => {
    const { populateCacheFromBody, registerImage, resolveRefsInHtml } = await freshCache();
    const first = image();
    const second = image();
    const count = watchWalks();

    populateCacheFromBody('walk-changed', `<img src="${first}">`);
    populateCacheFromBody('walk-changed', `<img src="${first}"><img src="${second}">`);

    expect(count.walks).toBe(2);
    const ref = registerImage(second); // already there: registering again returns its ref
    expect(resolveRefsInHtml(ref)).toBe(second);
  });

  // Breaks: an image other threads' work pushed out of the cache never comes
  // back while this thread stays open, because its body was "already walked".
  it('walks again after the cache has evicted anything', async () => {
    const { populateCacheFromBody, registerImage, resolveRefsInHtml } = await freshCache();
    const kept = image();
    const ref = registerImage(kept);
    const body = `<p>logo</p><img src="${kept}">`;
    populateCacheFromBody('walk-evicted', body);

    // Other threads' images flood the cache past its 300-entry cap.
    for (let i = 0; i < 310; i += 1) registerImage(image());
    expect(resolveRefsInHtml(ref)).toBe(ref);

    populateCacheFromBody('walk-evicted', body);

    expect(resolveRefsInHtml(ref)).toBe(kept);
  });

  // Nothing to walk: a body not downloaded yet.
  it('does nothing for a message without a body', async () => {
    const { populateCacheFromBody } = await freshCache();
    const count = watchWalks();

    populateCacheFromBody('walk-empty', null);
    populateCacheFromBody('walk-empty', '');
    populateCacheFromBody('walk-empty', undefined);

    expect(count.walks).toBe(0);
  });

  // Breaks: opening a long reply chain scans the thread's images once per
  // message per arrival — quadratic in the thread. Each body may be walked
  // once. Counted scans, not time: deterministic on any machine, CI included.
  it('walks each body of a long reply chain once while its bodies arrive', async () => {
    const { populateCacheFromBody } = await freshCache();
    const bodies = replyChainBodies(56, 200);
    const count = watchWalks();

    // The effect's loop: after each arrival, every body present is offered.
    for (let arrived = 1; arrived <= bodies.length; arrived += 1) {
      bodies.forEach((body, index) => populateCacheFromBody(`chain-walk-${index}`, index < arrived ? body : null));
    }

    expect(count.walks).toBe(bodies.length);
  });
});
