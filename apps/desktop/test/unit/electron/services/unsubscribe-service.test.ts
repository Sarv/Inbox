import { EventEmitter } from 'node:events';
import type { ClientRequest } from 'node:http';
import { request as realHttpsRequest, type RequestOptions } from 'node:https';
import { createServer, type LookupFunction, type Server } from 'node:net';

import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { RefusedDestinationError, USER_AGENT, type HttpsRequest, type Resolver } from '../../../../electron/services/sender-identity-fetch';
import {
  MAX_REDIRECTS,
  ONE_CLICK_FAILURE,
  ONE_CLICK_TIMEOUT_MS,
  postOneClick,
  publicOneClickFetch,
  type FetchLike,
} from '../../../../electron/services/unsubscribe-service';

/**
 * What breaks if this suite goes red: the one-click unsubscribe POST. Every
 * failure here is a request that leaves the reader's machine differently from
 * how RFC 8058 says it should — or a click reported as successful that changed
 * nothing, which leaves them believing they have left a list they are still on.
 */

const BODY = 'List-Unsubscribe=One-Click';

/** A fetch that answers each call from a scripted list, recording what it got. */
function scriptedFetch(responses: Array<{ status: number; location?: string } | Error>) {
  const calls: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const next = responses[calls.length - 1] ?? { status: 200 };
    if (next instanceof Error) throw next;
    return {
      status: next.status,
      headers: { get: (name: string) => (name.toLowerCase() === 'location' ? next.location ?? null : null) },
    };
  };
  return { impl, calls };
}

describe('postOneClick', () => {
  // The request RFC 8058 specifies, exactly: POST, form encoding, the fixed
  // token as the whole body. A sender's endpoint that receives anything else
  // is entitled to ignore it, and nothing tells the reader it did.
  it('sends the RFC 8058 request and reports the endpoint accepting it', async () => {
    const { impl, calls } = scriptedFetch([{ status: 200 }]);

    expect(await postOneClick('https://brand.example/u/abc', BODY, impl)).toEqual({ ok: true, status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://brand.example/u/abc');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(calls[0].init.body).toBe(BODY);
  });

  // Redirects are followed manually so the body is never handed onward to a
  // Location the caller has not inspected — see the http case below.
  it('follows an https redirect and posts the body again at the new address', async () => {
    const { impl, calls } = scriptedFetch([
      { status: 302, location: 'https://brand.example/confirm' },
      { status: 204 },
    ]);

    expect(await postOneClick('https://brand.example/u', BODY, impl)).toEqual({ ok: true, status: 204 });
    expect(calls.map((c) => c.url)).toEqual(['https://brand.example/u', 'https://brand.example/confirm']);
    expect(calls[1].init.body).toBe(BODY);
  });

  it('resolves a relative Location against the current address', async () => {
    const { impl, calls } = scriptedFetch([{ status: 301, location: '/u/v2' }, { status: 200 }]);

    await postOneClick('https://brand.example/u/abc', BODY, impl);
    expect(calls[1].url).toBe('https://brand.example/u/v2');
  });

  // THE regression: an http hop would replay the unsubscribe token in clear
  // text, handing anyone on the path the ability to unsubscribe this reader.
  it('refuses to follow a redirect off https', async () => {
    const { impl, calls } = scriptedFetch([{ status: 302, location: 'http://brand.example/u' }]);

    const result = await postOneClick('https://brand.example/u', BODY, impl);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/will not follow/);
    expect(calls).toHaveLength(1);
  });

  it('refuses a redirect with no Location, and one that will not parse', async () => {
    const noLocation = scriptedFetch([{ status: 302 }]);
    expect((await postOneClick('https://x.example/u', BODY, noLocation.impl)).ok).toBe(false);

    const unparseable = scriptedFetch([{ status: 302, location: 'http://[' }]);
    expect((await postOneClick('https://x.example/u', BODY, unparseable.impl)).ok).toBe(false);
  });

  // A sender whose endpoint loops must not keep the reader waiting forever,
  // nor keep re-posting the token to a chain of trackers.
  it('gives up after the redirect limit', async () => {
    const hops = Array.from({ length: MAX_REDIRECTS + 2 }, (_, i) => ({
      status: 302,
      location: `https://brand.example/u/${i + 1}`,
    }));
    const { impl, calls } = scriptedFetch(hops);

    const result = await postOneClick('https://brand.example/u/0', BODY, impl);
    expect(result).toEqual({ ok: false, status: null, error: 'Unsubscribe link redirected too many times' });
    expect(calls).toHaveLength(MAX_REDIRECTS + 1);
  });

  // Permanent: the endpoint answered and said no. The reader is told, rather
  // than shown a success for a request the sender rejected.
  it('reports a non-2xx answer as a failure carrying the status', async () => {
    const { impl } = scriptedFetch([{ status: 410 }]);
    const result = await postOneClick('https://brand.example/u', BODY, impl);
    expect(result).toEqual({ ok: false, status: 410, error: "The sender's server answered 410" });
  });

  // Transient: a blip, a DNS failure, or the deadline. Nothing changed, so
  // clicking again is safe — and `status: null` is what says "never answered".
  // Changed deliberately (CASA 6.2.1): `error` was the thrown error's own
  // message; it is now the fixed "could not reach" sentence.
  it('reports a thrown request as a failure with no status', async () => {
    const { impl } = scriptedFetch([new Error('ETIMEDOUT')]);
    expect(await postOneClick('https://brand.example/u', BODY, impl)).toEqual({
      ok: false,
      status: null,
      error: ONE_CLICK_FAILURE.unreachable,
    });
  });

  // Breaks: a network library's text (it names the sender's host, so one of
  // the reader's correspondents) reaches the window or app.log again.
  it('keeps the thrown error\'s text out of the answer and the log', async () => {
    const { impl } = scriptedFetch([Object.assign(new Error('getaddrinfo ENOTFOUND SENTINEL.brand.example'), { code: 'ENOTFOUND' })]);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    let result;
    try {
      result = await postOneClick('https://brand.example/u', BODY, impl);
    } finally {
      logs.stop();
    }
    expect(JSON.stringify(result)).not.toContain('SENTINEL');
    expect(logs.containing('SENTINEL')).toEqual([]);
    expect(logs.containing('ENOTFOUND')).toHaveLength(1);
  });

  // Breaks: a name that resolved to a private address is reported as "could
  // not reach" (the reader retries a link that will never be sent) instead of
  // as refused.
  it('reports a connect-time refusal as refused, not unreachable', async () => {
    const { impl } = scriptedFetch([new RefusedDestinationError('private-address', 'brand.example')]);
    expect(await postOneClick('https://brand.example/u', BODY, impl)).toEqual({
      ok: false, status: null, error: ONE_CLICK_FAILURE.refused,
    });
  });

  // THE regression this release closes: a crafted List-Unsubscribe header
  // turned one click into a POST to the reader's router, this computer or a
  // cloud metadata address. Every address and every redirect is held to the
  // public-https rule BEFORE anything is sent.
  it.each([
    ['plain http', 'http://brand.example/u'],
    ['a non-default port', 'https://brand.example:8443/u'],
    ['a private IP literal', 'https://192.168.1.1/u'],
    ['loopback', 'https://127.0.0.1/u'],
    ['the metadata service', 'https://169.254.169.254/latest/meta-data/'],
    ['something that is not a URL', 'not a url'],
  ])('refuses %s without sending anything', async (_label, url) => {
    const { impl, calls } = scriptedFetch([{ status: 200 }]);
    expect(await postOneClick(url, BODY, impl)).toEqual({ ok: false, status: null, error: ONE_CLICK_FAILURE.refused });
    expect(calls).toHaveLength(0);
  });

  // Breaks: a public first hop redirects the token to a private address and
  // it is posted there.
  it('refuses an https redirect to a private address, without posting to it', async () => {
    const { impl, calls } = scriptedFetch([{ status: 307, location: 'https://10.0.0.1/admin' }, { status: 200 }]);
    expect(await postOneClick('https://brand.example/u', BODY, impl)).toEqual({ ok: false, status: null, error: ONE_CLICK_FAILURE.refused });
    expect(calls.map((c) => c.url)).toEqual(['https://brand.example/u']);
  });

  // The request must be ABORTABLE, not merely un-awaited: a POST still running
  // after the reader was told it failed may yet unsubscribe them.
  it('arms an abort signal on every attempt', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { impl, calls } = scriptedFetch([{ status: 200 }]);

    await postOneClick('https://brand.example/u', BODY, impl);
    expect(timeout).toHaveBeenCalledWith(ONE_CLICK_TIMEOUT_MS);
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    timeout.mockRestore();
  });
});

/** A fake `https.request`: records what was sent, and answers through the guarded lookup as Node would. */
function fakeHttps(answer: { status?: number; location?: string; hang?: boolean; error?: Error } = {}) {
  const sent: Array<RequestOptions & { body?: string }> = [];
  const requests: Array<{ destroyed: boolean; destroyedWith?: unknown }> = [];
  const request: HttpsRequest = (options) => {
    const entry: RequestOptions & { body?: string } = { ...options };
    sent.push(entry);
    const req = new EventEmitter() as EventEmitter & { end: (body?: string) => void; destroy: (e?: unknown) => unknown; destroyed: boolean; destroyedWith?: unknown };
    req.destroyed = false;
    req.destroy = (error?: unknown) => {
      if (!req.destroyed && error) setImmediate(() => req.emit('error', error));
      req.destroyed = true;
      req.destroyedWith ??= error;
      return req;
    };
    requests.push(req);
    req.end = (body?: string) => {
      entry.body = body;
      (options.lookup as LookupFunction)(String(options.hostname), { all: true }, (err) => {
        if (err) { req.emit('error', err); return; }
        if (answer.error) { req.emit('error', answer.error); return; }
        if (answer.hang) return;
        req.emit('response', { statusCode: answer.status ?? 200, headers: answer.location ? { location: answer.location } : {} });
      });
    };
    return req as unknown as ClientRequest;
  };
  return { request, sent, requests };
}

const dns = (answers: Record<string, string>): Resolver => (host, _options, callback) =>
  setImmediate(() => {
    const address = answers[host];
    if (!address) callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }), []);
    else callback(null, [{ address, family: address.includes(':') ? 6 : 4 }]);
  });

const INIT = { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: BODY, redirect: 'manual' as const };

/** The default transport: Node https through sender identity's guarded lookup. */
describe('publicOneClickFetch', () => {
  // Breaks: the RFC 8058 POST is sent as a GET, without its body, with a
  // pooled socket (connected by code without the guarded lookup), or with a
  // path other than the one the sender named.
  it('POSTs the body to port 443 on a private socket, and answers the status and headers', async () => {
    const net = fakeHttps({ status: 302, location: 'https://brand.example/done' });
    const fetch = publicOneClickFetch({ resolve: dns({ 'brand.example': '209.85.220.41' }), request: net.request });

    const res = await fetch('https://brand.example/u/abc?list=7', INIT);

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://brand.example/done');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(net.sent).toHaveLength(1);
    expect(net.sent[0]).toMatchObject({ hostname: 'brand.example', port: 443, path: '/u/abc?list=7', method: 'POST', agent: false, body: BODY });
    expect(net.sent[0].headers).toEqual({
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': USER_AGENT,
      'Content-Length': String(BODY.length),
    });
    // Nothing of the answer is read: the socket is closed as soon as it arrives.
    expect(net.requests[0].destroyed).toBe(true);
  });

  // Breaks: a caller that skips the URL check gets an http or private address
  // posted to anyway.
  it('refuses an address that fails the public-https rule, sending nothing', async () => {
    const net = fakeHttps();
    const fetch = publicOneClickFetch({ request: net.request });
    await expect(fetch('http://brand.example/u', INIT)).rejects.toBeInstanceOf(RefusedDestinationError);
    await expect(fetch('https://127.0.0.1/u', INIT)).rejects.toBeInstanceOf(RefusedDestinationError);
    expect(net.sent).toHaveLength(0);
  });

  // Breaks: a public-looking name whose DNS answer is private (rebinding, a
  // captive portal, a hostile sender's zone) is connected to.
  it('refuses a name that resolves to a private address at connect time', async () => {
    const net = fakeHttps();
    const fetch = publicOneClickFetch({ resolve: dns({ 'rebind.example': '192.168.0.1' }), request: net.request });
    await expect(fetch('https://rebind.example/u', INIT)).rejects.toMatchObject({ name: 'RefusedDestinationError', reason: 'private-address' });
  });

  // Breaks: a DNS failure is mistaken for a refusal, or swallowed.
  it('passes a DNS failure through as it is', async () => {
    const net = fakeHttps();
    const fetch = publicOneClickFetch({ resolve: dns({}), request: net.request });
    await expect(fetch('https://gone.example/u', INIT)).rejects.toMatchObject({ code: 'ENOTFOUND' });
  });

  // Breaks: the deadline stops waiting but not the request, so a POST the
  // reader was told failed may still unsubscribe them later.
  it('stops the request itself when its signal aborts', async () => {
    const net = fakeHttps({ hang: true });
    const fetch = publicOneClickFetch({ resolve: dns({ 'brand.example': '209.85.220.41' }), request: net.request });
    const controller = new AbortController();
    const pending = fetch('https://brand.example/u', { ...INIT, signal: controller.signal });
    await new Promise((resolve) => setImmediate(resolve));
    const reason = new Error('deadline');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(net.requests[0].destroyed).toBe(true);
    expect(net.requests[0].destroyedWith).toBe(reason);
  });

  // Breaks: an abort whose reason is not an Error destroys the request with
  // nothing, which may never settle — the click would hang forever.
  it('still settles when the abort reason is not an Error', async () => {
    const net = fakeHttps({ hang: true });
    const fetch = publicOneClickFetch({ resolve: dns({ 'brand.example': '209.85.220.41' }), request: net.request });
    const controller = new AbortController();
    const pending = fetch('https://brand.example/u', { ...INIT, signal: controller.signal });
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort('stop');
    await expect(pending).rejects.toThrow('The unsubscribe request was stopped.');
  });

  // Breaks: an already-expired deadline still sends the POST.
  it('sends nothing when the signal has already aborted', async () => {
    const net = fakeHttps();
    const fetch = publicOneClickFetch({ resolve: dns({ 'brand.example': '209.85.220.41' }), request: net.request });
    await expect(fetch('https://brand.example/u', { ...INIT, signal: AbortSignal.abort(new Error('late')) })).rejects.toThrow('late');
    expect(net.sent).toHaveLength(0);
  });

  // Breaks: a response without a status reads as success, or crashes.
  it('reads a missing status as 0', async () => {
    const net = fakeHttps();
    const request: HttpsRequest = (options) => {
      const req = net.request(options) as unknown as EventEmitter;
      const original = req.emit.bind(req);
      req.emit = ((event: string, value?: unknown) => original(event, event === 'response' ? { headers: {} } : value)) as typeof req.emit;
      return req as unknown as ClientRequest;
    };
    const fetch = publicOneClickFetch({ resolve: dns({ 'brand.example': '209.85.220.41' }), request });
    expect((await fetch('https://brand.example/u', INIT)).status).toBe(0);
  });

  // The whole path the handler takes: postOneClick over the default transport.
  // Breaks: a hostile List-Unsubscribe that resolves privately is reported as
  // anything but refused, or is connected to.
  it('turns a private DNS answer into the refused sentence through postOneClick', async () => {
    const net = fakeHttps();
    const fetch = publicOneClickFetch({ resolve: dns({ 'rebind.example': '127.0.0.1' }), request: net.request });
    expect(await postOneClick('https://rebind.example/u', BODY, fetch)).toEqual({ ok: false, status: null, error: ONE_CLICK_FAILURE.refused });
  });
});

describe('publicOneClickFetch on real sockets: a refusal happens before any connection', () => {
  let server: Server | null = null;
  let connections = 0;
  const listen = () => new Promise<number>((resolve) => {
    connections = 0;
    server = createServer((socket) => { connections += 1; socket.destroy(); });
    server.listen(0, '127.0.0.1', () => resolve((server!.address() as { port: number }).port));
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  });
  /** The real `https.request`, aimed at the local server's port (the URL rule only allows 443). */
  const toPort = (port: number): HttpsRequest => (options) => realHttpsRequest({ ...options, port });

  // The control. Breaks (this test, not the product) if the server does not
  // count connections, which would let the refusal tests below pass vacuously.
  it('counts a connection when nothing refuses it', async () => {
    const port = await listen();
    const fetch = publicOneClickFetch({ resolve: dns({ 'brand.example': '209.85.220.41' }), request: (options) => realHttpsRequest({ ...options, port, lookup: undefined, hostname: '127.0.0.1' }) });
    await expect(fetch('https://brand.example/u', INIT)).rejects.toBeDefined();
    expect(connections).toBe(1);
  });

  // Breaks if `localhost`, resolved by the REAL system resolver, is posted to.
  it('refuses localhost through the system resolver, with no connection made', async () => {
    const port = await listen();
    expect(await postOneClick('https://localhost/u', BODY, publicOneClickFetch({ request: toPort(port) })))
      .toEqual({ ok: false, status: null, error: ONE_CLICK_FAILURE.refused });
    expect(connections).toBe(0);
  });

  // Breaks if a public-looking name whose DNS answer is 127.0.0.1 is connected to.
  it('refuses a name that resolves to 127.0.0.1, with no connection made', async () => {
    const port = await listen();
    const fetch = publicOneClickFetch({ resolve: dns({ 'rebind.example': '127.0.0.1' }), request: toPort(port) });
    await expect(fetch('https://rebind.example/u', INIT)).rejects.toBeInstanceOf(RefusedDestinationError);
    expect(connections).toBe(0);
  });
});
