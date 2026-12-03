import { readFileSync } from 'node:fs';

import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../packages/core/src/test-support/log-capture';
import { SYSTEM_HOST_RESOLVER, useSystemHostResolver } from '../../../electron/services/host-resolver';

// Chromium must resolve names through the OS. Its built-in resolver (on by
// default on macOS) queries the DNS server itself, and when that server is on
// the local network macOS asks "Allow "Electron" to find devices on local
// networks?" — the prompt 1.5.0 users saw on an office network.

describe('useSystemHostResolver', () => {
  // Breaks: the built-in resolver stays on, and macOS asks for Local Network
  // access on any network whose DNS server is a local address.
  it('turns off Chromium\'s built-in resolver and nothing else', () => {
    const configureHostResolver = vi.fn();
    expect(useSystemHostResolver({ configureHostResolver }, { warn: vi.fn() })).toBe(true);
    expect(configureHostResolver).toHaveBeenCalledTimes(1);
    expect(configureHostResolver).toHaveBeenCalledWith({ enableBuiltInResolver: false });
    // DNS-over-HTTPS and the other options keep Electron's defaults.
    expect(Object.keys(SYSTEM_HOST_RESOLVER)).toEqual(['enableBuiltInResolver']);
  });

  // Breaks: a caller mutates the shared options object and every later call
  // passes the changed value.
  it('passes a copy, never the shared constant', () => {
    const configureHostResolver = vi.fn();
    useSystemHostResolver({ configureHostResolver }, { warn: vi.fn() });
    expect(configureHostResolver.mock.calls[0]![0]).not.toBe(SYSTEM_HOST_RESOLVER);
    expect(Object.isFrozen(SYSTEM_HOST_RESOLVER)).toBe(true);
  });

  // Breaks: Electron refusing the call (called before ready, an API change)
  // throws out of startup and the app never opens; or the log line quotes the
  // error's message.
  it('keeps starting when Electron refuses, logging only what failed', () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const SENTINEL = 'SENTINEL-resolver-7c1d';
      const warn = vi.fn();
      const configureHostResolver = vi.fn(() => { throw Object.assign(new TypeError(`refused ${SENTINEL}`), { code: 'ERR_X' }); });
      expect(() => useSystemHostResolver({ configureHostResolver }, { warn })).not.toThrow();
      expect(useSystemHostResolver({ configureHostResolver }, { warn })).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('system DNS resolver'), expect.objectContaining({ name: 'TypeError', code: 'ERR_X' }));
      expect(JSON.stringify(warn.mock.calls)).not.toContain(SENTINEL);
      expect(logs.lines.join('\n')).not.toContain(SENTINEL);
    } finally {
      logs.stop();
    }
  });
});

describe('main.ts host resolver wiring', () => {
  const source = readFileSync(new URL('../../../electron/main.ts', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n');

  // Breaks: the switch runs before `ready` (Electron throws), after the first
  // request (that request already used the built-in resolver), or not at all.
  it('switches once, inside whenReady, before storage, windows or the updater start', () => {
    const ready = code.indexOf('app.whenReady().then(');
    const call = code.indexOf('useSystemHostResolver(app, logger);');
    expect(ready).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(ready);
    expect(code.match(/useSystemHostResolver\(/g)).toHaveLength(1);
    for (const later of ['reclaimSingleDevInstance(', 'ensureNativeSqliteLoadable()', 'createWindow(']) {
      const at = code.indexOf(later, ready);
      if (at > -1) expect(call, later).toBeLessThan(at);
    }
  });
});
