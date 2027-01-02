import {
  TABLE_REFLOW_CLASS,
  WIDE_TABLE_CSS,
  documentSurfaceCss,
  fitDocumentSurfaces,
  fitWideTables,
} from '@sarv-in/email-chat-view';
import { ImageOff } from 'lucide-react';
import { useRef, useEffect, useMemo, useState } from 'react';

import {
  CHAT_READING_BASE_PX,
  READING_BASE_PX,
  defaultReadingTypography,
  readingFontSize,
  readingFontStack,
  useAppearance,
  useResolvedTheme,
  type ReadingTypography,
} from '../appearance';
import { boundedHtml } from '../utils/bounded-html';
import { DARK_PAPER, applyEmailDarkMode } from '../utils/email-dark-mode';
import { withLeadingCsp } from '../utils/email-frame-csp';
import { collapseExcessBlankSpace, htmlLooksDesigned, trimTrailingWindowed } from '../utils/email-html';
import { replaceUpToLastClose, stripBlockingResources, sweepActiveTags } from '../utils/email-strip';
import { addToStartTags, readLink } from '../utils/email-tags';
import { createFrameGrowth, FRAME_PAGE_CSS, messageFrameHeight, withFixedWindowHeights } from '../utils/message-frame-height';
import { oncePerFrame, type FrameWork } from '../utils/once-per-frame';
import { openExternalLink, opensExternally } from '../utils/open-external';
import { withPlainTags } from '../utils/plain-tags';
import { canRememberSenderImages, rememberSenderImagesAllowed, useRemoteImageAutoLoad, type RemoteImageMessage } from '../utils/remote-images';
// Shared with Chat View rather than kept in a second copy here: the two
// renderers had the same two-step fit written twice, and the measurement is the
// part that is easy to get subtly wrong. The library owns it and its tests.

interface SandboxedEmailBodyProps {
  html: string;
  className?: string;
  /**
   * If true, render tables with visible borders + cell padding +
   * zebra rows. Used by Chat View bubbles where AI-extracted GFM
   * pipe tables would otherwise collapse to plain text columns.
   * Standard email view leaves it false so original-email tables
   * render with their own (or no) styling.
   */
  styledTables?: boolean;
  /**
   * If true, normalize typography and spacing aggressively:
   *   • Strip inline `font-size`, `font-family`, `line-height`,
   *     `margin`, `padding`, and `mso-*` declarations from style
   *     attributes.
   *   • Strip `class` attributes entirely.
   *   • Drop empty <p>/<div>/<span> and runs of redundant <br>.
   *
   * This is what Chat View wants — every bubble in the chat list
   * should share one font + one line-height regardless of which
   * sender ships which mail-client. Standard email view leaves this
   * OFF so single-email reads look identical to a raw mail viewer
   * — preserves the sender's font choices, paragraph rhythm,
   * intentional whitespace.
   */
  normalize?: boolean;
  /**
   * Make the iframe canvas TRANSPARENT (no forced white background) so whatever
   * is BEHIND the iframe shows through — e.g. a chat bubble's sender-color tint.
   * DECOUPLED from `normalize`: `normalize` also strips inline styles (which
   * would flatten a designed table's colors), whereas this only affects the
   * canvas background, so a designed email can keep its layout AND still show the
   * bubble tint. Text color stays theme-aware (light on dark) so it's readable on
   * either a light or dark bubble. Default false (opaque white canvas, as before).
   */
  transparentCanvas?: boolean;
  /**
   * Extra pixels added to the measured content height. The measurement
   * deliberately excludes trailing margins (no dead space in the read view), but
   * some embedded layouts (e.g. a signature's bottom row) sit flush and look
   * clipped. Callers that render such content can add a small buffer. Default 0
   * so the read view's exact fit is unchanged.
   */
  heightPadding?: number;
  /**
   * Block remote (http/https) images until the user opts in — the tracking-pixel
   * protection. Defaults to TRUE (the safe default for RECEIVED, untrusted mail).
   * Set FALSE for the user's OWN trusted content — signature previews, quoted
   * drafts, AI-polish previews — where their own logos must render immediately
   * and a "Load images" banner would be wrong.
   */
  blockRemoteImages?: boolean;
  /**
   * The received message these bytes belong to — its sender, tags, stored
   * authentication and account (`remoteImageFactsOf`). Decides whether remote
   * images auto-load (the ONE rule, `shouldAutoLoadRemoteImages`, kept current
   * as the reader's trust lists load or change), and "Always from this sender"
   * remembers its sender in its own account so their future mail auto-loads too
   * (not offered for mail in Spam or mail that failed its sender check).
   */
  remoteImagesFrom?: RemoteImageMessage | null;
}

/**
 * The library's wrapping step also lets a word break anywhere, so a table of ten
 * columns "fits" as columns of three letters and never gets to scroll. In a row
 * of three cells or more, which is a table of data, words stay whole: if that
 * is too wide, the library's next step makes the table scroll. A row of one or
 * two cells is usually page layout, where one long link must not make the
 * whole message scroll sideways.
 *
 * Said of each cell by its own place, not as `tr:has(> :nth-child(3)) > *`:
 * Chromium asks that of the row again for every cell in it, and a row of
 * 40,000 cells held the window for half a minute.
 */
const WHOLE_WORDS_IN_TABLES_CSS = [':nth-child(n+3)', ':nth-last-child(n+3)', ':nth-child(2):where(:nth-last-child(2))']
  .flatMap((cell) => [cell, `${cell} *`])
  .map((cell) => `.${TABLE_REFLOW_CLASS} tr > ${cell}`)
  .join(',') + '{word-break:normal;overflow-wrap:normal;}';

/**
 * Build the theming CSS we inject into the iframe head. This is the
 * UA-style baseline (font, color, link color, blockquote treatment)
 * that the email's own CSS can override. Designed to be unobtrusive
 * — we set defaults but never use !important, so any rule the email
 * author wrote wins.
 */
/**
 * The frame's own stylesheet.
 *
 * Exported for its tests: it is a pure function of the four flags, and the
 * flags are how the same component serves three different pages — a forced
 * white canvas, a tinted bubble that keeps the sender's layout, and a
 * normalized bubble that does not. Which rules reach which page is the part
 * that has actually been got wrong, and it is not reachable through the
 * component: jsdom neither lays out nor renders `srcdoc`.
 */
export function buildIframeCss(
  isDark: boolean,
  styledTables: boolean,
  normalize: boolean,
  transparentCanvas: boolean,
  darkCanvas = false,
  reading: ReadingTypography = defaultReadingTypography,
): string {
  // !important forces normalized typography across mismatched senders —
  // only applied when caller opts in (Chat View). Standard email view
  // keeps everything low-specificity so the email's own inline styles
  // win.
  const imp = normalize ? ' !important' : '';
  // The Standard single-email view (normalize=false) renders on a stable LIGHT
  // canvas like Gmail: email HTML is authored for a light background, so forcing
  // the app's dark theme onto it (transparent iframe → dark app bg shows
  // through, plus the message's own `prefers-color-scheme: dark` rules) turns
  // ordinary emails black. Chat bubbles (normalize=true) keep theme-aware colors
  // because they sit on a themed bubble, not a white page.
  // Transparent canvas (chat bubbles) when EITHER the aggressive normalize is on
  // OR the caller explicitly asked to keep the email's own styles but still let
  // the bubble tint show through (transparentCanvas).
  //
  // `darkCanvas` is the third way out of the white page, and the only one that
  // reaches the Standard view: the reader opted into dark message bodies and
  // `applyEmailDarkMode` has re-coloured the sender's own declarations for a
  // dark surface, so the white page is no longer the page this mail is written
  // for. The rules below therefore split on TWO questions, not one — "is this
  // the Standard reading pane" (which still wants its attachment-chip and
  // wide-table fixes) and "is the canvas white" (which decides the colours.)
  // The reader's own typography. Omitted, this is exactly what the function
  // emitted before the setting existed, so a caller that does not care about
  // it gets byte-identical CSS.
  const bodyPx = readingFontSize(normalize ? CHAT_READING_BASE_PX : READING_BASE_PX, reading.size);
  const standardView = !normalize && !transparentCanvas;
  const lightCanvas = standardView && !darkCanvas;
  const emailDark = isDark && !lightCanvas;
  const fg = emailDark ? 'hsl(210, 40%, 98%)' : 'hsl(222.2, 84%, 4.9%)';
  const link = emailDark ? 'hsl(217.2, 91.2%, 59.8%)' : 'hsl(221.2, 83.2%, 53.3%)';
  const quoteBorder = emailDark ? 'hsl(217.2, 32.6%, 17.5%)' : 'hsl(214.3, 31.8%, 91.4%)';
  const quoteFg = emailDark ? 'hsl(215, 20.2%, 65.1%)' : 'hsl(215.4, 16.3%, 46.9%)';

  // Chat View tables — opt-in via styledTables. AI-extracted GFM
  // markdown tables collapse to plain text without borders + padding.
  const tableBorder = emailDark ? 'hsl(217.2, 32.6%, 22%)' : 'hsl(214.3, 31.8%, 87%)';
  const tableHeaderBg = emailDark ? 'hsl(217.2, 32.6%, 14%)' : 'hsl(210, 40%, 96%)';
  const tableRowAltBg = emailDark ? 'hsl(217.2, 32.6%, 11%)' : 'hsl(210, 40%, 98.5%)';
  // Semi-transparent theme wash laid OVER a sender's cell colour to soften it
  // into a readable pastel (their hue shows through at ~35%). White-ish in
  // light mode, dark in dark mode, so text stays legible on top either way.
  const cellWash = emailDark ? 'rgba(17, 24, 39, 0.62)' : 'rgba(255, 255, 255, 0.64)';
  // The opaque sibling of the wash: the page a ruled data table is drawn as,
  // put back under it once the canvas behind is the sender's colour rather
  // than the white page their mail was written for.
  const tableSheet = emailDark ? 'rgb(17, 24, 39)' : 'rgb(255, 255, 255)';
  const tableCss = styledTables ? `
    table:not([cellspacing]):not([cellpadding]) {
      max-width: 100%;
      border-collapse: collapse;
      margin: 0.5em 0;
      border: 1px solid ${tableBorder};
    }
    table:not([cellspacing]):not([cellpadding]) th,
    table:not([cellspacing]):not([cellpadding]) td {
      border: 1px solid ${tableBorder};
      padding: 6px 10px;
      text-align: left;
      vertical-align: top;
    }
    table:not([cellspacing]):not([cellpadding]) thead th,
    table:not([cellspacing]):not([cellpadding]) th {
      background: ${tableHeaderBg};
      font-weight: 600;
    }
    table:not([cellspacing]):not([cellpadding]) tbody tr:nth-child(even) td {
      background: ${tableRowAltBg};
    }
  ` : '';

  // Note the selectors carry low specificity. Email authors using
  // table-layout shells with their own cellspacing/cellpadding +
  // inline styles are not affected — their styles win every time.
  // The !important rules below force consistent typography across
  // every bubble — emails routinely inline `style="font-family:Arial"`
  // or `font-family:Calibri` per-element, which produces a patchwork
  // chat view with each bubble in a different font. We override:
  //   • font-family — always the app's sans stack
  //   • font-size — 13.5px base (headings keep their proportional size)
  //   • line-height — 1.55 for comfortable reading
  //   • color — theme foreground
  // We do NOT force background-color, padding/margin on tables, or
  // image dimensions — those are part of the email's intentional
  // layout (gray-page-bg invoice cards etc.) and stay intact.
  //
  // The dark canvas has to be declared INSIDE the document, not only on the
  // frame element. `color-scheme` on the <iframe> sets what
  // `prefers-color-scheme` resolves to for the page it embeds, but that page
  // keeps a colour scheme of its own — `normal`, i.e. light — and the UA paints
  // the frame's canvas from THAT. So a message re-coloured for a dark page was
  // still being drawn on an opaque WHITE one: light-grey text on white, which
  // is exactly what "dark email bodies does nothing" looked like. Nothing else
  // emits it, so every other view renders byte-identically to before.
  //
  // It paints the PAPER a re-coloured message is drawn on, not merely "not
  // white": the mirror of the forced white canvas below it. Leave the canvas
  // transparent and the app's chrome shows through, so a message's own
  // `background: white` — which the engine moves to that same paper — lands as
  // a lighter slab on top of the chrome instead of disappearing into the page.
  return `
    html, body {
      margin: 0;
      padding: 0;
      ${darkCanvas ? `color-scheme: dark; background-color: ${DARK_PAPER};` : ''}
      ${lightCanvas ? 'background-color: #ffffff;' : ''}
    }
    body, body * {
      font-family: ${reading.fontStack}${imp};
      line-height: 1.55${imp};
    }
    body {
      font-size: ${bodyPx}px${imp};
      color: ${fg};
      word-wrap: break-word;
      overflow-wrap: break-word;
      /* Never let a wide child (fixed-width table, long recipient list,
         unbroken URL) push a scrollbar onto the whole message. Wide tables
         get their OWN contained scroll via the rule below. */
      overflow-x: hidden;
    }
    html, body { max-width: 100%; }
    ${FRAME_PAGE_CSS}
    /* Force uniform body text size on every common inline + block tag.
       With normalize=true (Chat View) we !important this so inline
       \`<span style="font-size:10pt">\` from Outlook / pasted Word
       content can't break the bubble's typographic rhythm. Headings
       below get their own rule with higher specificity.
       AI Chat View uses 15px — slightly smaller than Standard view's
       16px. The bubble shell already gives the message its own
       visual frame, so dialing the text down keeps long replies
       skimmable without sacrificing the sender's bold/italic/color
       emphasis (which is preserved verbatim). */
    body p, body div, body span, body li, body td, body th, body dd, body dt,
    body b, body strong, body em, body i, body u, body small, body a, body font {
      font-size: ${bodyPx}px${imp};
    }
    /* Headings keep their proportional sizing but use the same family.
       !important when normalized so the body * rule doesn't override. */
    body h1 { font-size: 1.5em${imp}; margin: 0.6em 0 0.4em; }
    body h2 { font-size: 1.3em${imp}; margin: 0.6em 0 0.4em; }
    body h3 { font-size: 1.15em${imp}; margin: 0.5em 0 0.3em; }
    body h4, body h5, body h6 { font-size: 1em${imp}; margin: 0.5em 0 0.3em; }
    /* Paragraph rhythm. !important only when normalize=true (Chat View) so
       per-<p> inline margins Outlook ships don't fragment the bubble
       rhythm. Standard view leaves these as low-specificity defaults
       so the sender's intentional spacing wins. */
    body p { margin: 0 0 0.5em 0${imp}; }
    body p:last-child { margin-bottom: 0${imp}; }
    body > div { margin: 0 0 0.5em 0${imp}; }
    body > div:last-child { margin-bottom: 0${imp}; }
    /* Explicit marker type so bullets/numbers always render (an inline
       list-style:none from a sender's layout trick can still override — no
       !important). Guarantees our own sent lists show markers in the thread. */
    body ul { list-style-type: disc; margin: 0.3em 0 0.5em${imp}; padding-left: 1.5em; }
    body ol { list-style-type: decimal; margin: 0.3em 0 0.5em${imp}; padding-left: 1.5em; }
    body li { margin: 0.1em 0${imp}; }
    /* Zero out trailing margin/padding on whatever the last element
       actually is — covers cases where the last child is something
       other than <p> or <div> (e.g. <span>, <font>, <table>, <br>).
       Without this, content like "<div>text</div><br>" leaves a blank
       line at the bottom of the bubble. */
    body > *:last-child {
      margin-bottom: 0${imp};
      padding-bottom: 0${imp};
    }
    a { color: ${link}; }
    img { max-width: 100%; height: auto; }
    ${standardView ? `
    /* Un-clip attachment-name chips that cap themselves with a fixed
       max-width + ellipsis (+ a fixed-height overflow:hidden wrapper) tuned for
       the sender's OWN narrower webfont; with our system-font fallback the name
       clips a few characters early (e.g. Google Calendar showing
       "Madhav_Sethi -" instead of "Madhav_Sethi - S.E..pdf"). Google's chip
       is <table class="attachment-chip"> whose td/div/a all clip, so relax the
       whole chain. Also cover any titled, inline-ellipsis element generically.
       Scoped to the Standard view; ordinary one-line truncated buttons/headings
       (no attachment-chip class, no title) are untouched. */
    .attachment-chip, .attachment-chip td, .attachment-chip div, .attachment-chip a,
    [title][style*="ellipsis"] {
      max-width: none !important;
      height: auto !important;
      overflow: visible !important;
      text-overflow: clip !important;
      white-space: normal !important;
      overflow-wrap: break-word;
    }` : ''}
    /* Chat View enforces ONE clean table style on EVERY table, overriding
       whatever layout/border/width/height the sender (or a mangled
       re-serialization) inlined — senders ship "width:0px", "table-layout:fixed",
       "white-space:nowrap", fixed row heights, 0px borders, etc. that make
       data tables collapse or read as mush. We force clean structure (theme
       borders, padding, layout) and SOFTEN the sender's cell colours rather
       than dropping them: a translucent theme wash is composited OVER their
       background-color (background-image beats the background shorthand), so
       their hue shows through as a light pastel, and text is forced to the
       theme colour so it stays readable on top. A genuinely wide table scrolls
       WITHIN itself (contained scrollbar) rather than stretching the bubble.
       Standard email view leaves the sender's table layout untouched. */
    ${normalize ? `
    table {
      width: max-content !important; max-width: 100% !important;
      table-layout: auto !important; border-collapse: collapse !important;
      display: block; overflow-x: auto;
      margin: 0.5em 0 !important; border: 1px solid ${tableBorder} !important;
    }
    table td, table th {
      border: 1px solid ${tableBorder} !important;
      padding: 6px 10px !important;
      text-align: left; vertical-align: top;
      white-space: normal !important; word-break: break-word;
      height: auto !important; min-width: 0 !important;
      background-image: linear-gradient(${cellWash}, ${cellWash}) !important;
      color: ${fg} !important;
    }
    table a { color: ${link} !important; }
    ` : ''}
    ${(!normalize && transparentCanvas) ? `
    /* Designed tables in a chat bubble: soften the sender's saturated cell
       colours into readable pastels using the SAME wash the normalized path
       uses, but WITHOUT restructuring their table layout. Scoped to cells that
       actually declare a background (bgcolor / inline background, or a coloured
       row) so plain cells are left untouched, and the theme text colour is
       forced on top so white-on-dark headers stay legible once lightened. */
    table td[bgcolor], table th[bgcolor],
    table td[style*="background"], table th[style*="background"],
    table tr[bgcolor] td, table tr[bgcolor] th {
      background-image: linear-gradient(${cellWash}, ${cellWash}) !important;
      color: ${fg} !important;
    }
    ` : ''}
    ${standardView ? '' : `
    /* Told apart by measurement in \`fitDocumentSurfaces\` (called from the
       measurement pass below), because no selector can tell white from teal:
         - a wrapper whose white is the EDITOR's — Word and Outlook stamp
           \`background:white\` on ordinary paragraphs — is blanked, so the
           bubble's tint runs under the whole message instead of showing
           around an opaque slab covering part of it;
         - a ruled data table IS drawn as paper with lines on it, so once the
           page behind is tinted it gets its sheet back and its plain rows read
           white again.
       Chat View only. The Standard pane is excluded on BOTH its canvases: on
       the white one the message is already on the page it was written for, and
       on the dark one \`applyEmailDarkMode\` has re-coloured that editor white
       into a dark surface, so there is no slab left to blank and no measured
       pass (\`fitDocumentSurfaces\`) marking one. */
    ${documentSurfaceCss(tableSheet)}
    `}
    ${normalize ? '' : `
    /* A table too wide for the message is first allowed to wrap its text, and
       scrolls on its own only if that still isn't enough — rather than being
       clipped by the body. Standard view only: the normalized path above
       already restructures every table. */
    ${WIDE_TABLE_CSS}
    ${WHOLE_WORDS_IN_TABLES_CSS}
    `}
    pre, code {
      white-space: pre-wrap;
      max-width: 100%;
      overflow-x: auto;
      font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace${imp};
    }
    blockquote {
      border-left: 3px solid ${quoteBorder};
      margin: 0.5em 0;
      padding-left: 1em;
      color: ${quoteFg};
    }
    ${tableCss}
  `;
}


/**
 * Wrap a fragment (no <html>/<body>) in a minimal HTML document so
 * iframe srcdoc has a real document to render. Full HTML documents
 * pass through unchanged so the email's own <style> block ordering,
 * media queries, and body attributes work natively.
 *
 * Either way, our theme `<style>` is injected at the END of <head>
 * so it provides defaults BUT loses to any selector the email
 * author wrote (later-defined rules of equal specificity win).
 */
/**
 * Final cleanup pass on the email HTML before it goes into the iframe:
 *
 *   • Strip `font-size:` and `font-family:` declarations from inline
 *     `style="..."` attrs. We normalize typography via our injected
 *     theme CSS (!important font-family + uniform font-size) and
 *     these inline overrides are exactly what produced the
 *     patchwork-fonts look the user complained about.
 *   • Strip `class="..."` attrs entirely. The email's own <style>
 *     blocks are already stripped (stripBlockingResources removes
 *     them), so classes are dead weight that only invite the kind
 *     of overrides we just normalized away.
 *   • Collapse 3+ consecutive `<br>` → 2 (mail clients leave huge
 *     whitespace blocks around quote attribution).
 *   • Drop empty `<p></p>` / `<div></div>` tags.
 *   • Collapse runs of 3+ newlines in the HTML source to 2 (cosmetic,
 *     keeps the cached body compact).
 */
/** Exported for tests (pure HTML transform). */
export function normalizeHtmlForBubble(html: string): string {
  let out = html;

  // Strip the inline-style declarations that fight our normalized
  // theme CSS: font-size/font-family override the typography stack;
  // margin/padding/line-height override the uniform paragraph
  // rhythm; mso-* are Outlook Word-only and have no effect anyway.
  //
  // INTENTIONALLY KEPT:
  //   • font-weight       — preserves <span style="font-weight:bold">
  //   • font-style        — preserves italic
  //   • text-decoration   — preserves underline / strikethrough
  //   • color, background-color — preserves the sender's emphasis
  //   • text-align, width, border, display, vertical-align — layout
  const KILL_DECL = /^(font-size|font-family|line-height|margin(-top|-bottom|-left|-right)?|padding(-top|-bottom|-left|-right)?|mso-[a-z-]+)\s*:/i;
  // Also drop declarations whose VALUE references an undefined CSS
  // var (var(--compose-editor-bg, white) from Sarv's editor,
  // var(--outlook-…) from Outlook web). Those resolve to the
  // fallback color (usually white), which renders as a highlight
  // strip on a dark-theme bubble. The sender almost certainly didn't
  // intend a literal-white background — they just inherited it from
  // the compose editor's CSS-var theme.
  const KILL_VAR_VALUE = /var\s*\(\s*--/i;
  out = out.replace(/\sstyle\s*=\s*("|')([^"']*)\1/gi, (_full, quote: string, css: string) => {
    const trimmed = css
      .split(';')
      .map(d => d.trim())
      .filter(d => d && !KILL_DECL.test(d) && !KILL_VAR_VALUE.test(d))
      .join('; ');
    return trimmed ? ` style=${quote}${trimmed}${quote}` : '';
  });

  // Strip HTML4 <font face="..." size="..." color="..."> attributes
  // — these aren't CSS so the regex above doesn't touch them, but
  // they're a common Outlook / signed-from-mobile source of stray
  // sizing. Leave the <font> tag itself (CSS rules above pin its
  // font-size + font-family); just delete its sizing attributes.
  // KEEP `color=` because the user wants sender's color emphasis to
  // survive — only kill face/size.
  out = out.replace(/<font\b([^<>]*)>/gi, (_full, attrs: string) => {
    const cleanedAttrs = attrs
      .replace(/\s(face|size)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    return `<font${cleanedAttrs}>`;
  });

  // Strip class attrs entirely (their referencing <style> is gone).
  out = out.replace(/\sclass\s*=\s*("|')[^"']*\1/gi, '');

  // Drop Outlook's namespaced <o:p> tags entirely — they render as
  // empty paragraphs in non-Office viewers and add bogus gaps.
  out = out.replace(/<\/?o:p\b[^<>]*>/gi, '');

  // Drop `<br>` tags that come right after a block-closing tag.
  // `</div><br>` and `</p><br>` produce a DOUBLE line break (the
  // closing tag already produces one) which is the main reason
  // div-paragraph bodies look more loosely spaced than p-paragraph
  // bodies. Strip the redundant <br> so block-tag siblings rely on
  // CSS margin alone for consistent rhythm.
  out = out.replace(
    /<\/(div|p|h[1-6]|li|ul|ol|td|tr|blockquote|table|section|article|header|footer)>\s*<br\s*\/?>/gi,
    '</$1>',
  );

  // Collapse 2+ <br> in a row → single <br>. Mail clients often
  // emit 2-4 <br> in a row as fake paragraph spacing; the CSS
  // already handles paragraph spacing via div/p margin so multiple
  // <br> just stack visible line breaks the user didn't intend.
  out = out.replace(/(?:<br\s*\/?>\s*){2,}/gi, '<br>');

  // Drop empty paragraphs / divs (any combo of whitespace + <br> inside).
  // `(?:\s|<br>)*` matches exactly what `\s*(?:<br>\s*)*\s*` did, without
  // the ambiguity that made a long run of spaces quadratic.
  out = out.replace(/<p[^<>]*>(?:\s|<br\s*\/?>)*<\/p>/gi, '');
  out = out.replace(/<div[^<>]*>(?:\s|<br\s*\/?>)*<\/div>/gi, '');

  // Collapse 2+ source newlines → single newline (HTML ignores
  // these for rendering, but keeping them tight avoids subtle
  // whitespace artefacts and shrinks the cached body string).
  out = out.replace(/\n{2,}/g, '\n');

  return trimTrailingDeadSpace(out);
}

/**
 * Trim trailing whitespace + empty/break tags from the END of the body so the
 * iframe's measured height doesn't reserve dead space at the bottom. Repeats
 * until nothing else can be stripped — mail clients often nest
 * `<div><br></div><div>&nbsp;</div>` several deep at the end. Applied to EVERY
 * body (normalized or not): the height measurement excludes trailing margins
 * but still counts trailing empty ELEMENTS as layout, which is the "too much
 * blank space" the raw single-email view otherwise shows.
 */
/** Exported for tests (pure HTML transform). */
export function trimTrailingDeadSpace(html: string): string {
  // Bounded to a tail window so a large body can't turn the anchored `$`
  // regexes below into O(n^2). See trimTrailingWindowed.
  return trimTrailingWindowed(html, peelTrailingDeadSpace);
}

/** Trailing entities that render as nothing visible. */
const BLANK_ENTITIES = ['&nbsp;', '&#xa0;', '&#160;', '&zwnj;', '&zwj;'];
const TRAILING_BREAK_TAG = /^<(?:br|hr)\s*\/?>$/i;

/**
 * Remove the trailing run of whitespace, blank entities and `<br>`/`<hr>` tags
 * — exactly what `/(?:\s|&nbsp;|&#xA0;|&#160;|&zwnj;|&zwj;|<br\s*\/?>|<hr\s*\/?>)+$/i`
 * removed, in one backwards pass. The three kinds end in different characters
 * (whitespace, `;`, `>`), so peeling from the end is unambiguous.
 */
function stripTrailingBlankTokens(html: string): string {
  let end = html.length;
  for (;;) {
    if (end > 0 && /\s/.test(html[end - 1])) { end -= 1; continue; }
    if (html[end - 1] === ';') {
      const entity = BLANK_ENTITIES.find((e) => html.slice(Math.max(0, end - e.length), end).toLowerCase() === e);
      if (entity) { end -= entity.length; continue; }
    }
    if (html[end - 1] === '>') {
      const start = html.lastIndexOf('<', end - 1);
      if (start >= 0 && TRAILING_BREAK_TAG.test(html.slice(start, end))) { end = start; continue; }
    }
    return html.slice(0, end);
  }
}

function peelTrailingDeadSpace(html: string): string {
  let out = html;
  let prev;
  // Hard cap on peel passes. Belt-and-suspenders against a pathological body:
  // this function must NEVER be able to wedge the render thread (an earlier
  // single-regex version backtracked catastrophically and froze the whole UI).
  let guard = 0;
  do {
    prev = out;
    // 1. Strip the trailing run of whitespace / &nbsp; & zero-width entities /
    //    <br> / <hr>. Scanned BACKWARDS (stripTrailingBlankTokens): the
    //    anchored `(?:…)+$` regex this replaces restarted at every position of
    //    a long whitespace run that didn't reach the end — quadratic within the
    //    tail window, ~60 ms of main-thread time per crafted email.
    out = stripTrailingBlankTokens(out);
    // 2. Strip ONE trailing empty <p>/<div>/<span>/<font> (inner content of
    //    whitespace / <br> / entities only). Kept as a SEPARATE regex from
    //    step 1 on purpose: combining the container alternative with the plain
    //    whitespace/<br> alternatives under one `(?:…)+$` is what created the
    //    overlapping nested-quantifier pattern that backtracked exponentially.
    //    Here the inner group's alternatives are likewise disjoint on their
    //    first char, so it stays linear. The loop peels nested wrappers one
    //    layer per pass.
    out = out.replace(
      /<(p|div|span|font)\b[^<>]*>(?:<br\s*\/?>|&nbsp;|&#xA0;|&#160;|&zwnj;|&zwj;|\s)*<\/\1>$/i,
      '',
    );
  } while (out !== prev && ++guard < 10000);
  return out;
}

/** Exported for tests (pure HTML transform). */
/** Exported for tests (pure HTML transform); lives in utils/email-strip. */
export { stripBlockingResources };

export function buildSrcdoc(html: string, themeCss: string, normalize: boolean, allowRemoteImages: boolean): string {
  // The CSP (email-frame-csp.ts) blocks every remote fetch the regex stripper
  // missed: no remote fonts, stylesheets, scripts or frames, and remote images
  // only after the user's "Load images" (or an auto-load rule). It is placed
  // FIRST, before any email bytes, by withLeadingCsp below — never spliced in
  // at the email's own </head>, which the email controls.
  const themeStyle = `<style data-sarv-theme>${themeCss}</style>`;
  // Strip blocking resources, then normalize fonts + classes + whitespace
  // before injection.
  // stripBlockingResources is ALWAYS applied (drops <script>/<style>/MSO
  // and CSP-doomed <link> tags — required for the iframe to render
  // without console noise and CORS-failed font fetches). The aggressive
  // normalize pass (typography/class/spacing strip) is opt-in via the
  // `normalize` prop — chat bubbles want it for visual consistency,
  // standard single-email view wants the raw rendering.
  // First of all, no cut may turn hidden text into words or links (utils/plain-tags).
  // Window-relative heights go next, so the strip has the last word on the text.
  const safe = stripBlockingResources(withFixedWindowHeights(withPlainTags(html)));
  // Full typography/spacing normalize is opt-in (chat bubbles). The raw view
  // still gets two spacing passes, because "render it as the sender sent it"
  // was never meant to include the sender's dead space:
  //   • trimTrailingDeadSpace — always; it's what closes the gap at the bottom.
  //   • collapseExcessBlankSpace — only for bodies that DON'T look designed.
  //     A marketing template's empty rows are spacers holding its layout
  //     together; a hand-written mail's stacked empty <p>s are just a wall of
  //     nothing the reader has to scroll past. Skipping designed bodies is what
  //     keeps heavy HTML rendering exactly as-is.
  const trimmed = trimTrailingDeadSpace(safe);
  // Swept again last: the normalize pass deletes markup (`<o:p>`, empty
  // blocks, attributes), and a deletion can splice a new link or script
  // together (see sweepActiveTags).
  const swept = sweepActiveTags(normalize
    ? normalizeHtmlForBubble(safe)
    : (htmlLooksDesigned(trimmed) ? trimmed : collapseExcessBlankSpace(trimmed)));
  // Only now is every tag there that the frame will have. The sweep keeps the
  // last word on what is written out again.
  const bounded = boundedHtml(swept);
  const cleaned = bounded === swept ? swept : sweepActiveTags(bounded);
  // Detect a full HTML document by presence of <html> or <body>.
  const hasHtmlTag = /<html\b/i.test(cleaned);
  const hasBodyTag = /<body\b/i.test(cleaned);

  if (hasHtmlTag) {
    // The theme goes at the end of an existing <head> when there is a real
    // one; otherwise right after the CSP. Either way the CSP itself is first.
    if (/<head\b/i.test(cleaned)) {
      const themed = cleaned.replace(/<\/head>/i, `${themeStyle}</head>`);
      return withLeadingCsp(themed, allowRemoteImages, themed === cleaned ? themeStyle : '');
    }
    return withLeadingCsp(cleaned.replace(/<html\b[^<>]*>/i, (m) => `${m}<head>${themeStyle}</head>`), allowRemoteImages);
  }
  if (hasBodyTag) {
    // Has <body> but no <html>/<head>. Wrap.
    return withLeadingCsp(`<!DOCTYPE html><html><head>${themeStyle}</head>${cleaned}</html>`, allowRemoteImages);
  }
  // Plain fragment.
  return withLeadingCsp(`<!DOCTYPE html><html><head>${themeStyle}</head><body>${cleaned}</body></html>`, allowRemoteImages);
}

/** The link, or the piece of an image map, that a click inside the framed body landed on. */
const linkAt = (target: EventTarget | null): Element | null => (target as Element | null)?.closest('a, area') ?? null;

/**
 * The link a click inside the framed body landed on, when the app opens it —
 * or null, to leave the click to the frame's own default action.
 *
 * The link rule is the shared one (utils/open-external), the same the chat
 * view's link clicks and its "Open link" follow. This listener used to carry a
 * copy of it that checked `mailto:` in lower case only, so a sender's
 * `MAILTO:` link was taken for a web link and sent down the browser path that
 * `mailto:` never takes. Both spellings now go the same way: left to the
 * default action, which is a window-open request (forceLinksExternal) that the
 * main process hands to the system mail handler.
 *
 * An anchor with no `href` whose text is a URL counts as that URL —
 * plaintext-converted mail often wraps a bare address that way.
 */
export function frameLinkToOpen(target: EventTarget | null): string | null {
  const link = linkAt(target);
  if (!link) return null;
  let href = link.getAttribute('href')?.trim();
  if (!href) {
    const text = (link.textContent || '').trim();
    if (/^https?:\/\//.test(text)) href = text;
  }
  return href && opensExternally(href) ? href : null;
}

/**
 * Whether a click landed on a link to a place in the same message (`#prices`),
 * which is then brought into sight.
 *
 * The frame cannot do that itself: a framed message has no address of its own,
 * so `#prices` is a place on the APP's page, and that page took the place of the
 * message.
 */
export function followJump(target: EventTarget | null): boolean {
  const link = linkAt(target);
  const href = link?.getAttribute('href')?.trim();
  if (!link || href === undefined || (href !== '' && !href.startsWith('#'))) return false;
  const page = link.ownerDocument;
  const name = href.slice(1);
  const place = [name, decoded(name)].map((one) => page.getElementById(one) ?? page.getElementsByName(one)[0]).find(Boolean);
  (place ?? (/^(?:top)?$/i.test(name) ? page.body : null))?.scrollIntoView();
  return true;
}

function decoded(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * An address that is all of a link's text. One with quotes or spaces in it is left to the click listener, and so is one
 * whose end would close the comment (`-->`, `--!>`) or the section (`]]>`) that the link may stand in.
 */
const BARE_ADDRESS = /(https?:\/\/[^\s<>"'`]*[^\s<>"'`\-!\]])[ \t\n\f\r]*<\/a>/iy;

/**
 * Add href to <a> tags that wrap a URL in their text but have no href —
 * common in plaintext-converted-to-HTML output. Done on the source
 * string before srcdoc so the iframe sees correct anchors.
 */
/** Exported for tests (pure HTML transform). */
export function fixBareLinks(html: string): string {
  return addToStartTags(html, 'a', (from) => {
    const { href, end } = readLink(html, from);
    if (href !== undefined || end === -1) return '';
    BARE_ADDRESS.lastIndex = end;
    const address = BARE_ADDRESS.exec(html)?.[1];
    return address ? `href=${address}` : '';
  });
}

/**
 * Force every link to open OUT of the frame, in the source string.
 *
 * The iframe's sandbox is `allow-same-origin allow-popups` — no
 * `allow-top-navigation`, so a link cannot hijack the app window, but nothing
 * stops it navigating the IFRAME. A click then replaced the email body with the
 * remote page, rendered inside the inbox. Reported in the field on a hotel
 * booking mail whose "Online Account" link loaded in place.
 *
 * A runtime click listener already tries to catch this and call
 * `openExternal`, but it can only attach once the iframe document has parsed,
 * and it gives up after ~1s of polling. A large marketing email — exactly the
 * kind full of links — is what loses that race, and it loses it silently.
 *
 * `target="_blank"` removes the race instead of narrowing it: the click becomes
 * a window-open request, which Electron routes to `setWindowOpenHandler` in
 * main.ts, which opens it in the real browser and denies the popup. No
 * JavaScript in this component has to run at all, and `allow-popups` is already
 * in the sandbox so the request is permitted to reach that handler.
 *
 * `rel=noreferrer` because the target must never get a handle back to this frame
 * (it includes `noopener`), and a mail's link should not leak the referrer. The
 * sender's own `rel` or `target` comes second, and does not count.
 *
 * `mailto:` too, and the links of an image map. In a release the page's own
 * content security policy lets a frame go to no such address, before any guard
 * in main is asked: the message was gone and nothing opened. A window-open
 * request goes to main's external-link gate, which hands a `mailto:` to the
 * system mail handler.
 *
 * `href` is deliberately KEPT. Stripping it would neutralise navigation too,
 * but browsers style and expose `a[href]` specially: the link would lose its
 * affordance, its hover URL, and "Copy link address".
 */
export function forceLinksExternal(html: string): string {
  return ['a', 'area'].reduce((page, name) => addToStartTags(page, name, (from) => {
    const { href, end } = readLink(page, from);
    // Without an address there is nothing to open, unless the rest of the tag could not be read. And `#prices` is a place
    // in the message (followJump): asked to open that in a window, main does nothing.
    return (href === undefined ? end !== -1 : /^\s*(?:#|$)/.test(href)) ? '' : 'rel=noreferrer target=_blank';
  }), html);
}

/**
 * Make all <img> tags non-blocking. Without this, the iframe's `load`
 * event waits for every image to fetch before firing, so a designed
 * email with 30+ tracking pixels + content images blocks the entire
 * render until they all finish (or time out).
 *
 * Adds, whatever the sender wrote:
 *   - loading=lazy                → image fetches when scrolled into view, not on parse
 *   - decoding=async              → off-main-thread decode so it doesn't jank the iframe
 *   - referrerpolicy=no-referrer  → don't leak the user's referer to image hosts
 *
 * The lazy attr in particular changes everything: iframe `load` no
 * longer waits on offscreen images, so DOMContentLoaded happens
 * within milliseconds of srcdoc being set.
 */
/** Exported for tests (pure HTML transform). */
export function makeImagesNonBlocking(html: string): string {
  return addToStartTags(html, 'img', () => 'loading=lazy decoding=async referrerpolicy=no-referrer');
}

/**
 * Estimate the rendered height from the html's text length BEFORE the
 * iframe has measured itself: ~90 chars per line at typical bubble
 * width, ~21px line-height, clamped to 44..360px. The iframe stays
 * invisible (opacity 0) until the first real measurement lands, so the
 * estimate only needs to be close enough to avoid large scroll jumps —
 * the snap from estimate to measured height happens while the content
 * is still transparent.
 */
/** Exported for tests (pure HTML transform). */
export function estimateInitialHeight(html: string): number {
  const text = replaceUpToLastClose(html, '</style>', /<style[\s\S]*?<\/style>/gi, () => ' ')
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const lines = Math.max(1, Math.ceil(text.length / 90));
  return Math.max(44, Math.min(360, lines * 21 + 10));
}

/**
 * Renders email HTML inside an iframe (srcdoc). This is what Gmail,
 * Outlook web, ProtonMail, and effectively every modern email client
 * does — Shadow DOM is a half-measure that lets inheritable CSS leak
 * in and forces awkward <body>-to-<div> rewrites that break designed
 * email shells (gray page bg + white card layouts, table-based
 * centering with @media query breakpoints, etc.).
 *
 * Iframe properties we lean on:
 *  - `sandbox="allow-same-origin allow-popups"` keeps email JS from
 *    running while still letting the parent script read the iframe
 *    document for height measurement and link interception.
 *  - `srcdoc` puts the email's full HTML in its own document context,
 *    so <body> styles, @media queries, table layout, and the email's
 *    own <style> blocks all work natively without rewrites.
 *  - height auto-fits via ResizeObserver on iframe.contentDocument.body.
 */
export function SandboxedEmailBody({ html, className = '', styledTables = false, normalize = false, transparentCanvas = false, heightPadding = 0, blockRemoteImages = true, remoteImagesFrom }: SandboxedEmailBodyProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  // Dark message bodies are opt-in (Appearance -> "Dark email bodies"). They
  // only apply to the Standard reading pane: a chat bubble already renders on a
  // themed surface, and re-colouring the sender's HTML underneath one would
  // fight the tint rather than help it. `useAppearance` re-renders on the
  // change, so flipping the setting re-renders whatever message is open.
  const { darkenEmails, readingSize, readingFont } = useAppearance();
  const resolvedTheme = useResolvedTheme();
  // The reader's message-body typography. A stable object, so it can sit in the
  // effect dependencies below: rebuilding it every render would re-set `srcdoc`
  // every render, which resets scroll position and re-runs every measurement.
  const reading = useMemo<ReadingTypography>(
    () => ({ size: readingSize, fontStack: readingFontStack(readingFont) }),
    [readingSize, readingFont],
  );
  const standardView = !normalize && !transparentCanvas;
  // Memoised because it parses the whole message: this must run once per
  // message, not once per render of the pane around it.
  const dark = useMemo(
    () => applyEmailDarkMode(html, {
      enabled: darkenEmails && standardView,
      isDark: resolvedTheme === 'dark',
    }),
    [html, darkenEmails, standardView, resolvedTheme],
  );
  // Text-length-derived estimate stands in until the iframe document
  // reports a real height — kills the 80px → measured "pop" that used
  // to happen on every thread open.
  const estimatedHeight = useMemo(() => estimateInitialHeight(html), [html]);
  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);
  const recheckRef = useRef<(() => void) | null>(null);
  // Content fades in (~150ms) once the first real measurement lands,
  // so the estimate→measured resize happens while invisible.
  const [revealed, setRevealed] = useState(false);
  // Remote images are blocked (tracking-pixel protection) until the user opts in
  // per-message. `hasRemoteImages` drives the "Load images" banner; a remote
  // <img src> or a CSS url(http…) counts.
  // Kept as the html they were allowed FOR, so another message can never start
  // with this one's answer, not even for the moment before an effect resets it.
  const [imagesAllowedFor, setImagesAllowedFor] = useState<string | null>(null);
  const imagesLoaded = imagesAllowedFor === html;
  // The remote-image setting can opt OUT of blocking so users aren't clicking
  // "Load images" on every mail (see utils/remote-images for the modes). The
  // answer is SUBSCRIBED, not computed once: it flips the moment a trust list
  // finishes loading or changes — the reader allows this sender on another
  // message, a verified-brand lookup lands — so the first message opened after
  // launch no longer keeps its banner for a sender the reader already allowed.
  const autoLoadImages = useRemoteImageAutoLoad(remoteImagesFrom, blockRemoteImages);
  const effectiveBlock = blockRemoteImages && !autoLoadImages;
  const hasRemoteImages = useMemo(
    () => /<img\b[^<>]*\ssrc\s*=\s*["']?\s*https?:/i.test(html) || /url\(\s*["']?\s*https?:/i.test(html),
    [html],
  );

  // New html → new document: drop the stale measurement, re-block images, and
  // hide the iframe again until the new content has been measured once.
  useEffect(() => {
    setMeasuredHeight(null);
    setRevealed(false);
    setImagesAllowedFor(null);
  }, [html]);

  // Render → srcdoc, then measure body height + intercept link clicks in the
  // document that makes. ONE effect, because every new srcdoc is a new document:
  // when the two were apart, "Load images", a theme change or a reading setting
  // replaced the document while the observers stayed on the old one, and the
  // frame kept the height of a mail without its pictures. The end was cut off.
  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;

    const themeCss = buildIframeCss(
      resolvedTheme === 'dark',
      styledTables,
      normalize,
      transparentCanvas,
      dark.darkCanvas,
      reading,
    );
    // Lazy-load images BEFORE srcdoc so the iframe's load event isn't
    // gated on every image network request finishing. `dark.html` is the
    // message with its own colours already moved for a dark page (or the
    // untouched original on every other path).
    const lazied = makeImagesNonBlocking(dark.html);
    // Anchors get their href repaired first, THEN forced external — the order
    // matters: fixBareLinks mints hrefs that must also be made to open out.
    const fixed = forceLinksExternal(fixBareLinks(lazied));
    // Own/trusted content, or the auto-load setting, always loads; otherwise
    // received mail loads only once the user clicks "Load images".
    const doc = buildSrcdoc(fixed, themeCss, normalize, !effectiveBlock || imagesLoaded);

    // Setting srcdoc resets the iframe and re-fires onload. The frame still
    // holds the document it had until the new one is there.
    const replaced = iframe.contentDocument;
    iframe.srcdoc = doc;

    // Don't wait for the iframe `load` event — it fires only after every
    // subresource (images, background images, etc.) finishes, which can take
    // 30+ seconds for a designed marketing email even with lazy-loading.
    // Instead, poll for the inner document body to appear (within milliseconds
    // of srcdoc being set) and start measuring from there.
    let resizeObserver: ResizeObserver | null = null;
    let mutationObserver: MutationObserver | null = null;
    let remeasure: FrameWork | null = null;
    let pollHandle: number | null = null;
    let onWindowResize: (() => void) | null = null;
    let clickHost: HTMLElement | null = null;
    let onBodyClick: ((e: Event) => void) | null = null;
    let attached = false;

    const attach = () => {
      if (attached) return;
      const idoc = iframe.contentDocument;
      if (!idoc || idoc === replaced || !idoc.body || !idoc.body.firstChild) return;
      attached = true;

      const growth = createFrameGrowth();
      const measure = () => {
        // A follow-up timer can outlive its document.
        if (iframe.contentDocument !== idoc) return;
        // Before measuring: a table wider than the body would otherwise be
        // clipped away. Letting it reflow (and scrolling it if that isn't
        // enough) changes the height, so it has to happen first.
        if (!normalize) {
          try { fitWideTables(idoc); } catch { /* layout not ready — the next measurement retries */ }
        }
        if (normalize || transparentCanvas) {
          // Also before the height, and for the same reason: blanking the
          // editor's white collapses the margins it was holding open.
          try { fitDocumentSurfaces(idoc); } catch { /* layout not ready — the next measurement retries */ }
        }
        // Shared with Chat View rather than kept in a second copy here: this
        // was the same Range-then-scrollHeight measurement written twice, and
        // the copy here carried the same bug — it counted
        // `documentElement.scrollHeight`, which is never less than the iframe's
        // own height, so the measurement could grow but never shrink and a
        // short mail kept a screenful of empty space under its last line.
        const h = messageFrameHeight(idoc);
        if (h > 0) {
          if (idoc.readyState === 'loading') growth.messageChanged();
          const { clientHeight, clientWidth } = idoc.documentElement;
          if (growth.allows(h + heightPadding, clientHeight, clientWidth)) setMeasuredHeight(h + heightPadding);
          // First real measurement → safe to fade the content in.
          setRevealed(true);
        }
      };

      // Immediate measurement: body is parsed, text/inline images already
      // laid out. Lazy-loaded remote images may still be coming, but the
      // ResizeObserver below catches their reflows.
      measure();
      // Everything after that only ASKS for a measurement: each one lays the
      // whole message out, and a mail with thousands of pictures asks thousands
      // of times.
      remeasure = oncePerFrame(measure);
      const { request } = remeasure;
      const requestForChange = () => { growth.messageChanged(); request(); };
      recheckRef.current = () => { if (growth.isRepeating()) request(); };
      // A few follow-ups in case fonts (we strip @font-face but inline
      // <style> may still affect layout) or first-paint images shift things.
      request();
      setTimeout(request, 50);
      setTimeout(request, 200);
      setTimeout(request, 800);

      // Observe body resize for dynamic content (e.g. lazy images loading).
      try {
        resizeObserver = new ResizeObserver(request);
        resizeObserver.observe(idoc.body);
      } catch { /* ignore */ }

      // Each picture that arrives, or fails: a sender's `body { height: 100% }`
      // hides that growth from the observer above. `load` does not bubble, so
      // it is caught on the way down.
      idoc.addEventListener('load', requestForChange, true);
      idoc.addEventListener('error', requestForChange, true);

      // Observe DOM mutations.
      try {
        mutationObserver = new MutationObserver(request);
        mutationObserver.observe(idoc.body, { childList: true, subtree: true, attributes: true });
      } catch { /* ignore */ }

      // Re-measure on window resize since @media queries inside the
      // iframe may change content height at viewport breakpoints.
      onWindowResize = request;
      window.addEventListener('resize', onWindowResize);

      // Intercept anchor clicks → openExternal in default browser. Keep the
      // handler + its host so cleanup can detach it (the inner document is
      // usually discarded on srcdoc change/unmount, but remove it explicitly
      // for correctness and consistency with the other listeners).
      onBodyClick = (e) => {
        const href = frameLinkToOpen(e.target);
        if (!href && !followJump(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        if (href) openExternalLink(href);
      };
      clickHost = idoc.body;
      clickHost.addEventListener('click', onBodyClick);
    };

    // Poll for the document body to appear. With srcdoc, the iframe's
    // contentDocument is available immediately but the body is parsed
    // asynchronously over a few ticks. 16ms (~1 frame) is enough most
    // of the time; we cap at 60 polls (~1s) to avoid leaking.
    let polls = 0;
    const startPoll = () => {
      if (attached) return;
      attach();
      if (attached) return;
      if (polls++ > 60) return;
      pollHandle = window.setTimeout(startPoll, 16);
    };
    startPoll();

    // Belt-and-suspenders: attach also fires on `load` for cases where
    // polling missed (very small docs that finished parsing before our
    // first poll, or browsers that fire load before our poll runs).
    const onLoad = () => attach();
    iframe.addEventListener('load', onLoad);

    // Safety net: never leave content invisible. If no measurement has
    // landed after 1.2s (e.g. a lazy iframe far offscreen that hasn't
    // loaded yet), reveal at the estimated height — worst case is the
    // old resize-while-visible behavior, never a blank bubble.
    const revealTimer = window.setTimeout(() => setRevealed(true), 1200);

    return () => {
      iframe.removeEventListener('load', onLoad);
      if (pollHandle != null) clearTimeout(pollHandle);
      clearTimeout(revealTimer);
      remeasure?.stop();
      recheckRef.current = null;
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      if (onWindowResize) window.removeEventListener('resize', onWindowResize);
      if (clickHost && onBodyClick) clickHost.removeEventListener('click', onBodyClick);
    };
  }, [dark, resolvedTheme, styledTables, normalize, transparentCanvas, imagesLoaded, effectiveBlock, reading]);

  // The frame has its new height. One that was raised more than once is measured
  // again in it, so that a message that grows by itself is not taken for one
  // that only follows its frame.
  useEffect(() => { recheckRef.current?.(); }, [measuredHeight]);

  // Theme change: re-render so our injected <style> picks up new colors.
  useEffect(() => {
    const observer = new MutationObserver(() => {
      const iframe = iframeRef.current;
      if (!iframe) return;
      const idoc = iframe.contentDocument;
      if (!idoc) return;
      const isDark = document.documentElement.classList.contains('dark');
      const themeStyle = idoc.querySelector('style[data-sarv-theme]');
      if (themeStyle) {
        themeStyle.textContent = buildIframeCss(
          isDark,
          styledTables,
          normalize,
          transparentCanvas,
          dark.darkCanvas,
          reading,
        );
      }
    });

    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });

    return () => observer.disconnect();
  }, [dark, styledTables, normalize, transparentCanvas, reading]);

  return (
    <>
      {effectiveBlock && hasRemoteImages && !imagesLoaded && (
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-1.5 mb-1.5 rounded-md border border-border bg-muted/40 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5 min-w-0">
            <ImageOff className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="truncate">Remote images blocked to protect your privacy</span>
          </span>
          {canRememberSenderImages(remoteImagesFrom) ? (
            // Two buttons, because one of them is remembered (in the message's
            // own account) and listed under Security: a click must say so.
            <span role="group" aria-label="Load images" className="flex items-center gap-2 whitespace-nowrap flex-shrink-0">
              Load images:
              <button type="button" onClick={() => setImagesAllowedFor(html)} className="font-medium text-primary hover:underline">
                Only this time
              </button>
              <button
                type="button"
                onClick={() => {
                  rememberSenderImagesAllowed(remoteImagesFrom);
                  setImagesAllowedFor(html);
                }}
                className="font-medium text-primary hover:underline"
              >
                Always from this sender
              </button>
            </span>
          ) : (
            // Nobody to remember: no sender, or mail in Spam or that failed its
            // sender check, where the From is what a forger copies.
            <button
              type="button"
              onClick={() => setImagesAllowedFor(html)}
              className="font-medium text-primary hover:underline whitespace-nowrap flex-shrink-0"
            >
              Load images
            </button>
          )}
        </div>
      )}
      <iframe
      ref={iframeRef}
      // No allow-scripts: email JS never runs. allow-same-origin
      // gives the parent script DOM access (for height + clicks).
      // allow-popups so the email's links → window.open fall through
      // before our click interceptor catches and reroutes them.
      sandbox="allow-same-origin allow-popups"
      // The iframe is sized to its full content height, so it should never
      // show its OWN scrollbar — a single email expands fully and the outer
      // page scrolls. (`messageFrameHeight` counts everything the message
      // draws, its own margins included, so nothing is clipped by this.)
      scrolling="no"
      // loading="lazy" keeps off-screen iframes from spending CPU on
      // parse/layout until they scroll near the viewport. In chat
      // view with 10+ bubbles this turns "scrolly stutter while every
      // iframe lays out" into "instant first paint of the first 2-3".
      loading="lazy"
      className={className}
      style={{
        width: '100%',
        height: `${measuredHeight ?? estimatedHeight}px`,
        border: 0,
        display: 'block',
        // Transparent — the email's body styling provides any
        // background. The app shell's bg shows through if absent.
        backgroundColor: 'transparent',
        // The frame's colour scheme is what `prefers-color-scheme` resolves to
        // INSIDE it, and what its scrollbars and form controls are drawn with.
        // 'normal' everywhere else keeps a mail written for a light page off the
        // OS's dark preference; on the dark canvas the message has been
        // re-coloured for dark and the frame should say so.
        colorScheme: dark.darkCanvas ? 'dark' : 'normal',
        // Fade in once the first real measurement has landed so the
        // estimate→measured height snap happens while invisible.
        opacity: revealed ? 1 : 0,
        transition: 'opacity 150ms ease-out',
      }}
      title="Email body"
      />
    </>
  );
}
