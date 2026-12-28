import { runInNewContext } from 'node:vm';

import type { ExtensionSecurity } from '@sarvinbox/core';
import { describe, expect, it } from 'vitest';

import { PANEL_SDK_SOURCE } from '../../../../electron/services/extension-panel-sdk';

describe('panel antivirus SDK', () => {
  it('exposes the six promise based methods and only sends target ids and options', async () => {
    const requests: Array<{ channel: string; requestId: string; method: string; params?: unknown }> = [];
    let onMessage!: (event: { data: unknown }) => void;
    const window: { sarv?: { security: ExtensionSecurity }; addEventListener: (_name: string, callback: typeof onMessage) => void } = {
      addEventListener: (_name: string, callback: typeof onMessage) => { onMessage = callback; },
    };
    runInNewContext(PANEL_SDK_SOURCE, {
      window,
      parent: { postMessage: (request: typeof requests[number]) => requests.push(request) },
      console,
    });
    const security = window.sarv!.security;
    const calls = [
      security.getTargets(), security.getSetup(), security.openSetup(),
      security.submit(['opaque-attachment'], { includeBodyConsent: true }),
      security.get('job-1'), security.cancel('job-1'),
    ];
    expect(requests.map((request) => request.method)).toEqual([
      'security.getTargets', 'security.getSetup', 'security.openSetup',
      'security.submit', 'security.get', 'security.cancel',
    ]);
    expect(requests[3].params).toEqual({
      targetIds: ['opaque-attachment'], options: { includeBodyConsent: true },
    });
    expect(requests[4].params).toEqual({ jobId: 'job-1' });
    expect(requests[5].params).toEqual({ jobId: 'job-1' });
    requests.forEach((request, index) => onMessage({ data: {
      channel: request.channel, requestId: request.requestId, ok: true, value: index,
    } }));
    expect(await Promise.all(calls)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('propagates host permission errors to the panel caller', async () => {
    let request: { channel: string; requestId: string } | undefined;
    let onMessage!: (event: { data: unknown }) => void;
    const window: { sarv?: { security: ExtensionSecurity }; addEventListener: (_name: string, callback: typeof onMessage) => void } = {
      addEventListener: (_name: string, callback: typeof onMessage) => { onMessage = callback; },
    };
    runInNewContext(PANEL_SDK_SOURCE, {
      window, console, parent: { postMessage: (value: typeof request) => { request = value; } },
    });
    const pending = window.sarv!.security.submit(['body']);
    onMessage({ data: { ...request, ok: false, error: "Permission denied: 'security:scan-body'" } });
    await expect(pending).rejects.toThrow('security:scan-body');
  });
});

/**
 * How a panel looks when its author styled nothing.
 *
 * Regression: in the dark theme a panel with no colours of its own is black text on a white
 * page, and a long address in one makes the whole panel scroll sideways.
 */
describe('panel default look', () => {
  interface FakeRule { style?: string[]; cssRules?: FakeRule[]; styleSheet?: { cssRules: FakeRule[] } }

  /** Run the SDK in a page with these stylesheets, and answer with the rules it added. */
  function look(options: { rules?: FakeRule[]; unreadable?: boolean; markup?: boolean; loaded?: boolean } = {}): string[] {
    const added: string[] = [];
    const onLoad: Array<() => void> = [];
    class CSSStyleSheet {
      text = '';
      replaceSync(text: string) { this.text = text; }
    }
    const document = {
      readyState: options.loaded === false ? 'interactive' : 'complete',
      querySelector: () => (options.markup ? {} : null),
      styleSheets: [{ get cssRules() { if (options.unreadable) throw new Error('SecurityError'); return options.rules ?? []; } }],
      get adoptedStyleSheets(): CSSStyleSheet[] { return []; },
      set adoptedStyleSheets(sheets: CSSStyleSheet[]) { added.push(...sheets.map((sheet) => sheet.text)); },
    };
    const window = {
      addEventListener: (name: string, callback: () => void) => { if (name === 'load') onLoad.push(callback); },
    };
    runInNewContext(PANEL_SDK_SOURCE, { window, document, CSSStyleSheet, console, parent: { postMessage: () => {} } });
    if (options.loaded === false) {
      expect(added).toEqual([]);
      onLoad.forEach((callback) => callback());
    }
    return added;
  }

  it('follows the app theme and wraps long words when the page sets no colours', () => {
    const [css] = look({ rules: [{ style: ['font-size', 'margin'] }] });
    expect(css).toContain('color-scheme: light dark');
    expect(css).toContain('background-color: Canvas');
    expect(css).toContain('overflow-wrap: anywhere');
    // In a layer: whatever the panel's own stylesheet says wins, without a stronger selector.
    expect(css).toMatch(/^@layer /);
  });

  // Regression: a panel written for a white page (dark grey text, no background) becomes dark
  // grey on black once the default turns its page dark.
  it.each([
    ['a colour', { rules: [{ style: ['color'] }] }],
    ['a background inside a media query', { rules: [{ cssRules: [{ style: ['background-color'] }] }] }],
    ['a colour in an imported stylesheet', { rules: [{ styleSheet: { cssRules: [{ style: ['color'] }] } }] }],
    ['a colour in its markup', { markup: true }],
    ['a stylesheet that cannot be read', { unreadable: true }],
  ])('leaves the colours alone when the page has %s', (_case, options) => {
    const [css] = look(options);
    expect(css).not.toContain('color-scheme');
    expect(css).not.toContain('Canvas');
    expect(css).toContain('overflow-wrap: anywhere');
  });

  // Regression: the SDK runs before the panel's own stylesheet is in, finds no colours, and
  // turns a page dark that has them.
  it('decides only once the page has loaded', () => {
    expect(look({ loaded: false, rules: [{ style: ['color'] }] })[0]).not.toContain('color-scheme');
  });
});
