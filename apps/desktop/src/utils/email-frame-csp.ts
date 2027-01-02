/**
 * The Content-Security-Policy every rendered or printed email document carries,
 * and the ONE way it is put into that document.
 *
 * The policy blocks every remote fetch — scripts, stylesheets, fonts, frames,
 * and (unless the user chose to load them) images, the classic tracking pixel
 * that tells a sender you opened their mail, from where, and when.
 *
 * Placement is the whole defence. A `<meta>` CSP only applies if the parser
 * puts it in <head> and only to what comes after it. It used to be spliced in
 * at the email's own `</head>` — so an email with `<head` and no `</head>`, a
 * `</head>` inside a comment, or `<html` inside an attribute value got NO
 * policy, and the frame fell back to the app's, which allows https: images
 * (CASA M-4). Now it is the first thing in the document, before a single byte
 * of the email: the parser always places a leading <meta> in an implied
 * <head>, and nothing the email contains can come before it or wrap it.
 */

/** The CSP meta tag; remote http(s) images only when `allowRemoteImages`. */
export function emailFrameCsp(allowRemoteImages: boolean): string {
  const imgSrc = allowRemoteImages ? 'data: blob: https: http:' : 'data: blob:';
  return `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${imgSrc}; style-src 'unsafe-inline'; font-src data:;">`;
}

/**
 * What a page never shows stays hidden, whatever the email's own style sheets say of it
 * (`style{display:block}` shows the text of the next one, which is in none of the words the app reads, and in a
 * `<noframes>` tags are words, too).
 * An important rule in the first layer of a document has the last word over all others. The layer has no name: one with
 * a name can be opened again by the email, which would then add its own rules to it.
 *
 * Two things are out of its reach: an important rule in the element's own `style`, and the style sheet of a
 * `<template shadowrootmode>`. `withPlainTags` takes both out of a message, and the app reads such words.
 */
export const ALWAYS_HIDDEN = '<style>@layer{head,title,style,script,template,noembed,noframes{display:none!important}}</style>';

/**
 * Layouts with which a hundred characters of mail can hold the window for minutes: a browser tries them out again for
 * each one around them. Text in columns is as readable in one, and no mail program knows the others.
 *
 * `details::details-content` stands in a rule of its own, since a browser that does not know it drops the whole rule.
 */
export const PLAIN_LAYOUT =
  '<style>@layer{*,::before,::after{columns:auto!important;anchor-name:none!important;position-anchor:auto!important;position-try-fallbacks:none!important;reading-flow:normal!important}' +
  'details::details-content{columns:auto!important}marker *{marker:none!important}}</style>';

/**
 * `html` with the email CSP (and optional `extraHead`, e.g. a theme <style>)
 * placed before any of its content.
 *
 * A leading `<!DOCTYPE …>` is kept first, so the document parses exactly as
 * the email wrote it. (An iframe `srcdoc` document always renders in
 * standards mode, so this is belt and braces there; it matters if the same
 * document is ever loaded any other way, where a <meta> ahead of the doctype
 * would force quirks mode.) Nothing else may precede the policy.
 *
 * Only the whitespace the HTML parser itself skips before a doctype (TAB, LF,
 * FF, CR, SPACE) may come before it — NOT JavaScript's `\s`, which also
 * matches U+00A0, U+3000, U+2028, a second BOM and more. The parser reads
 * those as text: text opens <body>, the <meta> lands there, and Chromium
 * ignores a CSP <meta> outside <head>, so the email's images would load.
 */
export function withLeadingCsp(html: string, allowRemoteImages: boolean, extraHead = ''): string {
  const body = html.startsWith('﻿') ? html.slice(1) : html;
  const doctype = /^[\t\n\f\r ]*<!doctype[^>]*>/i.exec(body)?.[0] ?? '';
  return `${doctype}${emailFrameCsp(allowRemoteImages)}${ALWAYS_HIDDEN}${PLAIN_LAYOUT}${extraHead}${body.slice(doctype.length)}`;
}
