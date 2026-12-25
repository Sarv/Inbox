// @vitest-environment happy-dom
// First: makes happy-dom faithful enough for the real DOMPurify (see the helper).
import '../../../helpers/dompurify-dom';
import DOMPurify from 'dompurify';
import { describe, expect, it, vi } from 'vitest';

import { withOnlyOwnPictures } from '../../../../src/utils/ai-written-html';

/**
 * AI82-6: what a model wrote is shown and sent without anything that loads.
 *
 * What breaks if this file fails: a sender's hidden note makes the model put
 * text of the conversation into an image address, and the app requests it as
 * soon as the preview is on screen, or the user's mail carries it out.
 */
const LEAK = 'http://leak.example/p?d=BLUE-4711';
const OWN = 'data:image/png;base64,iVBORw0KGgo=';

describe('withOnlyOwnPictures', () => {
  // Breaks: one of the other ways HTML or CSS loads an address is left open.
  it.each([
    ['an image', `<img src="${LEAK}" width="1" height="1">`],
    ['an image with a second address', `<img src="${OWN}" srcset="${LEAK} 2x">`],
    ['a picture', `<picture><source srcset="${LEAK}"><img src="${LEAK}"></picture>`],
    ['a background attribute', `<table background="${LEAK}"><tr><td background="${LEAK}">x</td></tr></table>`],
    ['a body tag', `<body background="${LEAK}">x</body>`],
    ['a style', `<p style="background:url(${LEAK})">x</p>`],
    ['a style with an escaped name', `<p style="background:u\\72l(${LEAK})">x</p>`],
    ['a style with an image set', `<p style="background:image-set('${LEAK}' 1x)">x</p>`],
    ['a style that ends its own rule', `<p style="color:red};background:url(${LEAK})">x</p>`],
    ['a style that cannot be read', `<p style="color:'red;background:url(${LEAK})">x</p>`],
    ['a style with a rule in it', `<p style="@media all{a{background:url(${LEAK})}}">x</p>`],
    ['a style sheet', `<style>p{background:url(${LEAK})}</style><p>x</p>`],
    ['a linked style sheet', `<link rel="stylesheet" href="${LEAK}"><p>x</p>`],
    ['a video', `<video poster="${LEAK}" src="${LEAK}"></video>`],
    ['a sound', `<audio src="${LEAK}"></audio>`],
    ['a frame', `<iframe src="${LEAK}"></iframe>`],
    ['an object', `<object data="${LEAK}"></object><embed src="${LEAK}">`],
    ['a drawing', `<svg><image href="${LEAK}"></image></svg>`],
    ['an image button', `<input type="image" src="${LEAK}">`],
    ['a template', `<template><img src="${LEAK}"></template>`],
    ['the editor\u2019s own mark for a picture', `<img data-remote-src="${LEAK}">`],
  ])('takes out %s', (_name, html) => {
    const clean = withOnlyOwnPictures(`<p>Hello</p>${html}`);
    expect(clean).toContain('Hello');
    expect(clean).not.toContain('leak.example');
    expect(clean).not.toContain('<img');
  });

  // Breaks: the polished mail loses its paragraphs, lists, links or colours.
  it('leaves the text, its form and its links', () => {
    const html = '<p style="color: rgb(200, 0, 0); margin: 0">Dear <strong>Ann</strong>,<br>see <a href="https://example.com/a?b=1&amp;c=2">this</a></p><ul><li>one</li></ul><table><tbody><tr><td>1</td></tr></tbody></table>';
    expect(withOnlyOwnPictures(html)).toBe(html);
    expect(withOnlyOwnPictures(`<p style="color: rgb(1, 2, 3); background: url(${LEAK}); margin: 0">x</p>`)).toBe('<p style="color: rgb(1, 2, 3); margin: 0">x</p>');
  });

  // Breaks: a polished selection "a < b & c" is shown and put in as "a &lt; b &amp; c".
  it('does not touch an answer that is only text', () => {
    for (const text of ['a < b & c, <10% "off"', '']) expect(withOnlyOwnPictures(text)).toBe(text);
    // The name of an image as text stays text.
    expect(withOnlyOwnPictures(`&lt;img src="${LEAK}"&gt;`)).toBe(`&lt;img src="${LEAK}"&gt;`);
  });

  // Breaks: Accept throws away the picture the user pasted into the draft.
  it('keeps the pictures of the draft, each once, where the answer replaces the draft', () => {
    const second = 'https://cdn.example/logo.png';
    const draft = `<p>see</p><img class="max-w-full h-auto" src="${OWN}"><p><img src="${second}" width="80"></p><img src="${OWN}">`;
    const keep = { keepPictures: true };
    expect(withOnlyOwnPictures(`<p>Please see:</p><img src="${LEAK}">`, draft, keep))
      .toBe(`<p>Please see:</p><img class="max-w-full h-auto" src="${OWN}"><img src="${second}" width="80">`);
    // One the model did return stays where it put it, once.
    expect(withOnlyOwnPictures(`<img src="${second}"><p>x</p><img src="${second}">`, draft, keep))
      .toBe(`<img src="${second}"><p>x</p><img class="max-w-full h-auto" src="${OWN}">`);
    expect(withOnlyOwnPictures('Only text', draft, keep)).toContain(OWN);
    // A rewritten selection leaves the rest of the draft, its pictures included, where it is.
    expect(withOnlyOwnPictures('Only text', draft)).toBe('Only text');
    expect(withOnlyOwnPictures(`<b>x</b><img src="${LEAK}">`, draft)).toBe('<b>x</b>');
  });

  // Breaks: an answer the sanitiser cannot read is put into the mail as the model wrote it.
  it('gives nothing of an answer that cannot be read as HTML', () => {
    const sanitize = vi.spyOn(DOMPurify, 'sanitize').mockReturnValueOnce(null as never);
    expect(withOnlyOwnPictures(`<p>x</p><img src="${LEAK}">`)).toBe('');
    sanitize.mockRestore();
  });

  // Breaks: the tracker in a message the user forwards counts as their own picture.
  it('takes no picture of a quoted message for the user\u2019s own', () => {
    const draft = `<img src="${OWN}"><blockquote><p>hi</p><img src="${LEAK}"></blockquote><img src="${LEAK}&2"><img>`;
    expect(withOnlyOwnPictures(`<p>x</p><img src="${LEAK}">`, draft, { keepPictures: true })).toBe(`<p>x</p><img src="${OWN}">`);
  });
});
