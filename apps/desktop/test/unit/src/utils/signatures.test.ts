// @vitest-environment happy-dom
// normalizeSignatureHtml deliberately uses the browser's real CSS parser
// (DOMParser) rather than regex, so this file needs a DOM. Everything else here
// is pure + localStorage-backed.
// First: makes happy-dom faithful enough for the real DOMPurify (see the helper).
import '../../../helpers/dompurify-dom';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import type { AppSettings } from '../../../../src/components/settings/types';
import {
  getSignatureHtml,
  loadSignatureState,
  migrateSignatures,
  normalizeSignatureHtml,
  sanitizeSignatureHtml,
  signatureImageHtml,
} from '../../../../src/utils/signatures';

const SETTINGS_KEY = 'sarvinbox-settings';

const writeSettings = (settings: Partial<AppSettings> | string) => {
  localStorage.setItem(SETTINGS_KEY, typeof settings === 'string' ? settings : JSON.stringify(settings));
};

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('migrateSignatures', () => {
  // Users upgrading from the single-signature build must keep their signature —
  // dropping it means every mail they send suddenly has no sign-off.
  it('promotes the legacy single `signature` string into a named signature', () => {
    const out = migrateSignatures({ signature: '<p>Thanks, Advik</p>' });
    expect(out.signatures).toEqual([{ id: 'sig-legacy', name: 'My signature', html: '<p>Thanks, Advik</p>' }]);
    expect(out.defaultSignatureNew).toBe('sig-legacy');
    expect(out.defaultSignatureReply).toBe('sig-legacy');
  });

  it('is a no-op once `signatures` is populated (idempotent)', () => {
    const existing = [{ id: 'a', name: 'A', html: '<p>A</p>' }];
    const out = migrateSignatures({ signatures: existing, signature: '<p>legacy</p>' });
    expect(out.signatures).toBe(existing);
    expect(out.defaultSignatureNew).toBe('');
  });

  it('does not invent a signature from a blank/whitespace legacy value', () => {
    expect(migrateSignatures({ signature: '   ' }).signatures).toEqual([]);
    expect(migrateSignatures({}).signatures).toEqual([]);
  });

  it('keeps already-chosen defaults instead of overwriting them with the legacy id', () => {
    const out = migrateSignatures({ signature: '<p>x</p>', defaultSignatureNew: 'chosen', defaultSignatureReply: 'chosen2' });
    expect(out.defaultSignatureNew).toBe('chosen');
    expect(out.defaultSignatureReply).toBe('chosen2');
  });

  it('tolerates a non-array `signatures` from a corrupted settings blob', () => {
    const out = migrateSignatures({ signatures: 'nope' as unknown as AppSettings['signatures'] });
    expect(out.signatures).toEqual([]);
  });
});

describe('loadSignatureState', () => {
  it('returns the disabled defaults when nothing is stored', () => {
    expect(loadSignatureState()).toEqual({
      enabled: false,
      signatures: [],
      defaultNew: '',
      defaultReply: '',
      accountSignatures: {},
    });
  });

  it('reads the enabled flag and applies the legacy migration on read', () => {
    writeSettings({ signatureEnabled: true, signature: '<p>Legacy</p>' });
    const state = loadSignatureState();
    expect(state.enabled).toBe(true);
    expect(state.signatures[0].id).toBe('sig-legacy');
  });

  it('returns the safe defaults (never throws) on a corrupted settings blob', () => {
    writeSettings('{not json');
    expect(loadSignatureState().enabled).toBe(false);
  });

  it('ignores a non-object accountSignatures value', () => {
    writeSettings({ accountSignatures: 'oops' as unknown as AppSettings['accountSignatures'] });
    expect(loadSignatureState().accountSignatures).toEqual({});
  });
});

describe('getSignatureHtml', () => {
  const sigs = [
    { id: 'work', name: 'Work', html: '<p>Advik — Work</p>' },
    { id: 'personal', name: 'Personal', html: '<p>Advik</p>' },
  ];

  it('returns nothing while signatures are switched off', () => {
    writeSettings({ signatureEnabled: false, signatures: sigs, defaultSignatureNew: 'work' });
    expect(getSignatureHtml('new')).toBe('');
  });

  it('returns nothing when no signatures exist', () => {
    writeSettings({ signatureEnabled: true, signatures: [] });
    expect(getSignatureHtml('new')).toBe('');
  });

  it('picks the context-specific global default (new vs reply)', () => {
    writeSettings({ signatureEnabled: true, signatures: sigs, defaultSignatureNew: 'work', defaultSignatureReply: 'personal' });
    expect(getSignatureHtml('new')).toBe('<p>Advik — Work</p>');
    expect(getSignatureHtml('reply')).toBe('<p>Advik</p>');
  });

  it('lets a per-account override beat the global default', () => {
    // Replying from the Gmail account must use Gmail's signature, not the global one.
    writeSettings({
      signatureEnabled: true,
      signatures: sigs,
      defaultSignatureNew: 'work',
      defaultSignatureReply: 'work',
      accountSignatures: { 'acct-gmail': { reply: 'personal' } },
    });
    expect(getSignatureHtml('reply', 'acct-gmail')).toBe('<p>Advik</p>');
    expect(getSignatureHtml('new', 'acct-gmail')).toBe('<p>Advik — Work</p>'); // no `new` override ⇒ global
    expect(getSignatureHtml('reply', 'acct-other')).toBe('<p>Advik — Work</p>'); // unknown account ⇒ global
  });

  it('falls back to the FIRST signature when no default id is set at all', () => {
    writeSettings({ signatureEnabled: true, signatures: sigs });
    expect(getSignatureHtml('new')).toBe('<p>Advik — Work</p>');
  });

  // Breaks (compose-13): "No signature" is chosen in Settings, and every mail is
  // signed with the first signature all the same.
  it('adds none where "No signature" was chosen', () => {
    writeSettings({ signatureEnabled: true, signatures: sigs, defaultSignatureNew: '', defaultSignatureReply: 'personal' });
    expect(getSignatureHtml('new')).toBe('');
    expect(getSignatureHtml('reply')).toBe('<p>Advik</p>');
  });

  // Breaks (SET-D19): the account's own signature was deleted, Settings shows
  // "Use default" for it, and its mail goes out without any signature.
  it('uses the default for an account whose own signature is gone', () => {
    writeSettings({
      signatureEnabled: true, signatures: sigs, defaultSignatureNew: 'work', defaultSignatureReply: 'personal',
      accountSignatures: { 'acct-gmail': { new: 'deleted-id', reply: 'deleted-id' } },
    });
    expect(getSignatureHtml('new', 'acct-gmail')).toBe('<p>Advik — Work</p>');
    expect(getSignatureHtml('reply', 'acct-gmail')).toBe('<p>Advik</p>');
  });

  it('returns nothing when the configured default id no longer exists', () => {
    // A deleted signature must not silently fall back to an arbitrary other
    // signature — that would sign mail with the wrong identity.
    writeSettings({ signatureEnabled: true, signatures: sigs, defaultSignatureNew: 'deleted-id' });
    expect(getSignatureHtml('new')).toBe('');
  });
});

describe('normalizeSignatureHtml', () => {
  // Pasted corporate signatures often set border width+color WITHOUT a style.
  // Per CSS that renders NOTHING, so the divider bar visible in the paste editor
  // vanishes in the compose preview, the sent mail, and the recipient's client.
  it('adds the missing per-side border-style', () => {
    const out = normalizeSignatureHtml(
      '<div style="border-right-width: 2px; border-right-color: rgb(48,105,176)">x</div>',
    );
    expect(out).toContain('border-right-style: solid');
  });

  it('completes each of the four sides independently', () => {
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const out = normalizeSignatureHtml(`<div style="border-${side}-width: 1px">x</div>`);
      expect(out).toContain(`border-${side}-style: solid`);
    }
  });

  it('completes a width-only or color-only declaration', () => {
    expect(normalizeSignatureHtml('<div style="border-left-color: red">x</div>')).toContain('border-left-style: solid');
  });

  it('completes the all-sides shorthand form too', () => {
    const out = normalizeSignatureHtml('<div style="border-width: 2px; border-color: #306" >x</div>');
    expect(out).toContain('border-style: solid');
  });

  it('leaves a declaration that already has a style untouched', () => {
    const html = '<div style="border-right: 2px solid #306">x</div>';
    expect(normalizeSignatureHtml(html)).toBe(html); // unchanged ⇒ original string returned verbatim
    const explicit = '<div style="border-right-width:2px;border-right-style:dashed">x</div>';
    expect(normalizeSignatureHtml(explicit)).toBe(explicit);
  });

  it('is idempotent — a second pass changes nothing', () => {
    const once = normalizeSignatureHtml('<div style="border-top-width: 3px">x</div>');
    expect(normalizeSignatureHtml(once)).toBe(once);
  });

  it('leaves signatures with no styled elements exactly as they were', () => {
    const html = '<p>Thanks,<br>Advik</p>';
    expect(normalizeSignatureHtml(html)).toBe(html);
  });

  it('returns falsy input unchanged rather than throwing', () => {
    expect(normalizeSignatureHtml('')).toBe('');
    expect(normalizeSignatureHtml(undefined as unknown as string)).toBeUndefined();
  });

  it('preserves the rest of the signature markup (tables, images, links)', () => {
    const html = '<table><tr><td style="border-left-width:2px"><img src="cid:logo"><a href="https://sarv.com">sarv.com</a></td></tr></table>';
    const out = normalizeSignatureHtml(html);
    expect(out).toContain('cid:logo');
    expect(out).toContain('href="https://sarv.com"');
    expect(out).toContain('border-left-style: solid');
  });
});

describe('sanitizeSignatureHtml', () => {
  // Regression (L-10): this is what stands between a stored signature and the
  // main app document. Losing any of these strips lets script run in Settings.
  it('drops event handlers, scripts, javascript: URLs and data attributes', () => {
    const out = sanitizeSignatureHtml(
      '<p data-x="1">Hi</p><img src="x" onerror="alert(1)"><script>alert(2)</script>' +
        '<a href="javascript:alert(3)">x</a><svg onload="alert(4)"></svg>',
    );
    expect(out).toContain('Hi');
    expect(out).not.toMatch(/onerror|onload|<script|javascript:|data-x/i);
  });

  // Regression: the sanitiser is deliberately light-touch. A schema-style
  // allowlist here would flatten every designed signature a user pasted.
  it('keeps tables, inline styles, sizing attributes, links and inline images', () => {
    const html =
      '<table width="400" style="border-collapse:collapse"><tbody><tr>' +
      '<td valign="top" align="left" bgcolor="#eeeeee" style="color:#336699">' +
      '<img src="data:image/png;base64,AAAA" width="120" height="40" alt="">' +
      '<a href="https://sarv.com" target="_blank">sarv.com</a></td></tr></tbody></table>';
    const out = sanitizeSignatureHtml(html);
    for (const kept of [
      '<table', 'width="400"', 'border-collapse', 'valign="top"', 'align="left"', 'bgcolor="#eeeeee"',
      'color:#336699', 'src="data:image/png;base64,AAAA"', 'height="40"', 'href="https://sarv.com"', 'target="_blank"',
    ]) {
      expect(out).toContain(kept);
    }
  });
});

describe('signatureImageHtml', () => {
  // Regression (L-10): the picked image's data URL used to be interpolated into
  // the markup, so a `"` in it (from the file's MIME type) closed the attribute
  // and smuggled in an event handler.
  it('keeps the URL an attribute value even when it contains a quote', () => {
    const html = signatureImageHtml('data:image/png" onerror="alert(1);base64,AAAA');
    const img = new DOMParser().parseFromString(html, 'text/html').querySelector('img')!;
    expect(img.getAttributeNames().sort()).toEqual(['alt', 'src', 'style']);
    expect(img.getAttribute('src')).toBe('data:image/png" onerror="alert(1);base64,AAAA');
  });

  // Regression: a full-resolution photo must not land giant in the signature.
  it('caps the inserted image to the default width', () => {
    const img = new DOMParser()
      .parseFromString(signatureImageHtml('data:image/png;base64,AAAA'), 'text/html')
      .querySelector('img')!;
    expect(img.getAttribute('style')).toBe('width:200px;height:auto;');
    expect(img.getAttribute('alt')).toBe('');
  });
});
