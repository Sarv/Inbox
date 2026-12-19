/**
 * Mail-shaped HTML and MIME for the tests that pin "linear-time parsing reads
 * ordinary mail exactly as before": parse-mail (against `simpleParser`) and
 * html-text (against the converter and parser as written).
 *
 * Each HTML body is a parser rule a normalised or bounded reading could get
 * wrong, or a shape real mail takes: void elements and their end tags, `</p>`
 * and `</br>` with nothing open, start tags that close the element before
 * them, SVG and MathML self-closing tags, end tags that close several
 * elements or nothing, a tag cut off by the end of the body, entities,
 * comments and Outlook conditionals, script and style, nested layout tables,
 * images inline and by cid, and a long Gmail reply chain. Built, never
 * recorded: no real person's mail.
 */

/**
 * A Gmail-style reply chain: each reply quotes the previous one, one
 * blockquote deeper. `proseBytes` pads each reply with that much more text.
 */
export function replyChainHtml(levels = 40, proseBytes = 0): string {
  const prose = 'Thanks for the update on the quarterly plan &amp; the budget, see the numbers below. '.repeat(Math.ceil(proseBytes / 90));
  let html = '';
  for (let i = 1; i <= levels; i += 1) {
    let body = `<div dir="ltr"><p style="margin:0 0 12px 0;font-family:Arial">Reply ${i}: thanks for the update on the plan &amp; the budget. Let&#39;s review before Friday.</p>`;
    if (prose) body += `<p>${prose}</p><p>${prose}</p>`;
    for (let k = 0; k < 4; k += 1) {
      body += `<a href="https://site${k}.example.com/item/${i}/${k}?utm_source=mail&amp;id=${i * 10 + k}" target="_blank"><span style="font-size:13px">Item ${k}</span></a> &nbsp;|&nbsp; `;
    }
    body += `<img src="https://cdn.example.net/${i}.png" width="120" height="80" alt="Image ${i}">`;
    body += '<table cellpadding="0" cellspacing="0"><tbody>';
    for (let r = 0; r < 3; r += 1) body += `<tr><td style="padding:4px">Row ${r}</td><td align="right">${r * 7}.50</td></tr>`;
    body += '</tbody></table></div>';
    if (html) {
      body += `<br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Mon, 3 Nov 2026, Person ${i - 1} &lt;person${i - 1}@example.com&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${html}</blockquote></div>`;
    }
    html = body;
  }
  return html;
}

/** An Outlook-generated body: conditional comments, `o:p`, `font`, MSO styles. */
const OUTLOOK_HTML = [
  '<html xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">',
  '<head><meta http-equiv="Content-Type" content="text/html; charset=utf-8">',
  '<style><!-- p.MsoNormal {margin:0cm; font-size:11.0pt;} --></style>',
  '<!--[if gte mso 9]><xml><o:shapedefaults v:ext="edit" spidmax="1026" /></xml><![endif]-->',
  '</head><body lang="EN-GB" link="#0563C1">',
  '<div class="WordSection1"><p class="MsoNormal">Hi team,<o:p></o:p></p>',
  '<p class="MsoNormal"><o:p>&nbsp;</o:p></p>',
  '<p class="MsoNormal"><font face="Calibri" size="2">Please find the <b>numbers</b> below.</font><o:p></o:p></p>',
  '<table class="MsoTableGrid" border="1"><tr><td width="200"><p class="MsoNormal">Q1<o:p></o:p></p></td>',
  '<td><p class="MsoNormal">12,400<o:p></o:p></p></td></tr></table>',
  '<p class="MsoNormal">Regards,<br>Alex</font></span><o:p></o:p></p></div></body></html>',
].join('\n');

/** A newsletter: tables nested five deep, inline images, a button, a footer, entities. */
const NEWSLETTER_HTML = [
  '<!DOCTYPE html><html><body style="margin:0">',
  '<table width="100%" bgcolor="#f4f4f4"><tr><td align="center">',
  '<table width="600"><tr><td><table width="100%"><tr><td><table><tr><td>',
  '<table><tr><td><h1 style="font-size:24px">The Weekly&nbsp;Digest</h1></td></tr></table>',
  '</td></tr></table></td></tr></table></td></tr>',
  '<tr><td><img src="https://cdn.example.net/hero.jpg" alt="Hero" width="600"></td></tr>',
  '<tr><td><p>Five things you missed &mdash; and one you didn&rsquo;t.</p>',
  '<ul><li>First item<li>Second item<li>Third &amp; last</ul>',
  '<a href="https://news.example.com/read?id=1" style="background:#1a73e8;color:#fff">Read more &rarr;</a></td></tr>',
  '<tr><td style="font-size:11px;color:#888">You are receiving this because you subscribed. ',
  '<a href="https://news.example.com/unsubscribe">Unsubscribe</a> &copy; 2026 Example Ltd.</td></tr>',
  '</table></td></tr></table></body></html>',
].join('\n');

/** Every HTML body the identity tests read. */
export const HTML_MAIL_CORPUS: readonly string[] = [
  '',
  'bare text',
  '<p>unclosed <b>bold',
  '</div>stray close',
  '</div></span></b>',
  '<p>a</p></p></p>b',
  'x</p>y',
  'a</br>b<br/>c</img>d',
  '<img src="a.png"><hr><input value=1>after',
  '<div><p>a<div>b</div>c</p></div>',
  '<ul><li>one<li>two<li>three</ul>',
  '<ol><li>one</li><li>two<ul><li>nested<li>list</ul></li></ol>',
  '<table><tr><td>a<td>b<tr><td>c</table>',
  '<select><option>a<option>b<optgroup><option>c</select>',
  '<dl><dt>t<dd>d<dt>u</dl>',
  '<svg><path d="M0"/><circle r="1"/><g><rect/></g></svg><p>after</p>',
  '<math><mi/><mo>+</mo></math><b>x</b>',
  '<svg><![CDATA[raw]]><desc><b>html</b></desc></svg>',
  '<a href="https://one.example">x<a href="https://two.example">y</a>z</a>',
  '<div><span>unclosed</div>after',
  '<DIV CLASS="Up">case</div>',
  '<a href="1" href="2" data-x=\'q\' empty>dupes</a>',
  '<p>caf&eacute; &amp; &#112;al &lt;b&gt; &#x1F600; &nbsp;</p>',
  '<!-- comment --><!DOCTYPE html><?xml version="1.0"?>text',
  '<script>if (a < b) { x = "</div>"; }</script><style>p{}</style>visible',
  '<div><b><i>deep</b></i></div>',
  '<font face="Arial"><p>font around a paragraph</font> and after</p>',
  '<p>one<p>two<li>three<p>four',
  '<blockquote><p>quoted<blockquote>twice</blockquote></p></blockquote>',
  '<pre>  keep\n    spacing </pre><code>x = 1</code>',
  '<h1>Title</h1><h2>Sub</h2><h3>Small</h3><hr><p>Body</p>',
  '<img src="cid:logo@example" alt="Logo"><p>with an inline image</p>',
  '<div class="gmail_quote"><blockquote>quoted</blockquote></div>',
  '<form action="https://x.example"><input></form><area href="https://y.example">',
  '<div><span>cut off at <b',
  `${'<div>'.repeat(300)}three hundred deep${'</div>'.repeat(300)}`,
  `${'<div>'.repeat(200)}two hundred, never closed`,
  OUTLOOK_HTML,
  NEWSLETTER_HTML,
  replyChainHtml(),
];

/** A deterministic PRNG (mulberry32), so a generated corpus is the same on every run. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RANDOM_TAGS = ['div', 'p', 'span', 'b', 'i', 'a', 'li', 'ul', 'table', 'tr', 'td', 'font', 'blockquote', 'br', 'img', 'h2', 'pre'];
const RANDOM_WORDS = ['alpha', 'beta', 'gamma &amp; delta', 'caf&eacute;', '  spaced  ', '\n', 'x &lt; y'];

/**
 * `count` bodies of random markup: tags opened, closed, closed twice, closed
 * when never opened, and words between them, never nested near 512 deep. The
 * shapes nobody thought to write down, for the identity tests.
 */
export function randomHtmlBodies(count: number, seed = 20261203): string[] {
  const random = seededRandom(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const bodies: string[] = [];
  for (let b = 0; b < count; b += 1) {
    const open: string[] = [];
    let html = '';
    const steps = 20 + Math.floor(random() * 200);
    for (let s = 0; s < steps; s += 1) {
      const roll = random();
      if (roll < 0.35 && open.length < 120) {
        const tag = pick(RANDOM_TAGS);
        html += tag === 'a' ? '<a href="https://example.com/x">' : `<${tag}>`;
        if (tag !== 'br' && tag !== 'img') open.push(tag);
      } else if (roll < 0.5 && open.length > 0) {
        html += `</${open.pop() as string}>`;
      } else if (roll < 0.6) {
        html += `</${pick(RANDOM_TAGS)}>`;
      } else {
        html += pick(RANDOM_WORDS);
      }
    }
    bodies.push(html);
  }
  return bodies;
}

const CRLF = '\r\n';

const HEAD = ['From: Sender <sender@example.com>', 'To: reader@example.com', 'Subject: Corpus', 'Date: Thu, 03 Dec 2026 10:00:00 +0000', 'Message-ID: <corpus@example.com>', 'MIME-Version: 1.0'];

/** A single-part text/html message: the shape mailparser converts to text itself. */
export function htmlOnlyMessage(html: string, transferEncoding: '8bit' | 'base64' | 'quoted-printable' = '8bit'): Buffer {
  const encoded = transferEncoding === 'base64'
    ? (Buffer.from(html, 'utf8').toString('base64').match(/.{1,76}/g) ?? []).join(CRLF)
    : transferEncoding === 'quoted-printable'
      ? html.replace(/=/g, '=3D')
      : html;
  return Buffer.from([...HEAD, 'Content-Type: text/html; charset=utf-8', `Content-Transfer-Encoding: ${transferEncoding}`, '', encoded, ''].join(CRLF), 'utf8');
}

/** Every multipart shape that puts an HTML part beside, or instead of, a text part. */
export function multipartMessages(html: string): Array<[string, Buffer]> {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex').toString('base64');
  const message = (lines: string[]): Buffer => Buffer.from([...HEAD, ...lines, ''].join(CRLF), 'utf8');
  return [
    ['multipart/alternative: text and HTML', message([
      'Content-Type: multipart/alternative; boundary=ALT', '',
      '--ALT', 'Content-Type: text/plain; charset=utf-8', '', 'The plain version, https://example.com/plain', '',
      '--ALT', 'Content-Type: text/html; charset=utf-8', '', html, '',
      '--ALT--',
    ])],
    ['multipart/mixed: text beside HTML (mailparser converts the HTML)', message([
      'Content-Type: multipart/mixed; boundary=MIX', '',
      '--MIX', 'Content-Type: text/plain; charset=utf-8', '', 'A text part first, see https://example.com/a', '',
      '--MIX', 'Content-Type: text/html; charset=utf-8', '', html, '',
      '--MIX', 'Content-Type: text/plain; charset=utf-8', '', 'and a text part last', '',
      '--MIX--',
    ])],
    ['multipart/mixed: an alternative, then a second HTML part', message([
      'Content-Type: multipart/mixed; boundary=OUT', '',
      '--OUT', 'Content-Type: multipart/alternative; boundary=IN', '',
      '--IN', 'Content-Type: text/plain; charset=utf-8', '', 'plain alternative', '',
      '--IN', 'Content-Type: text/html; charset=utf-8', '', '<p>html alternative</p>', '',
      '--IN--', '',
      '--OUT', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
      (Buffer.from(html, 'utf8').toString('base64').match(/.{1,76}/g) ?? []).join(CRLF), '',
      '--OUT--',
    ])],
    ['multipart/report: a bounce quoting an HTML-only message inline', message([
      'Content-Type: multipart/report; report-type=delivery-status; boundary=REP', '',
      '--REP', 'Content-Type: text/plain; charset=utf-8', '', 'Your message could not be delivered.', '',
      '--REP', 'Content-Type: message/delivery-status', '', 'Reporting-MTA: dns; mx.example.com', '', 'Final-Recipient: rfc822; gone@example.com', 'Action: failed', 'Status: 5.1.1', '',
      // Inline: mailparser reads the quoted message's parts as the message's own,
      // with its headers as text, and converts its HTML.
      '--REP', 'Content-Type: message/rfc822', 'Content-Disposition: inline', '',
      'From: Reader <reader@example.com>', 'To: gone@example.com', 'Subject: Original', 'Date: Wed, 02 Dec 2026 09:00:00 +0000', 'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8', '', html, '',
      '--REP--',
    ])],
    ['multipart/related: HTML-only with a cid image (not converted)', message([
      'Content-Type: multipart/related; boundary=REL', '',
      '--REL', 'Content-Type: text/html; charset=utf-8', '', `<img src="cid:logo@example">${html}`, '',
      '--REL', 'Content-Type: image/png', 'Content-ID: <logo@example>', 'Content-Transfer-Encoding: base64', '', png, '',
      '--REL--',
    ])],
    ['multipart/mixed: text, related HTML with a cid image, and a file', message([
      'Content-Type: multipart/mixed; boundary=M2', '',
      '--M2', 'Content-Type: text/plain; charset=iso-8859-1', 'Content-Transfer-Encoding: quoted-printable', '', 'Caf=E9 first', '',
      '--M2', 'Content-Type: multipart/related; boundary=R2', '',
      '--R2', 'Content-Type: text/html; charset=utf-8', '', `<p><img src="cid:logo@example" alt="L"></p>${html}`, '',
      '--R2', 'Content-Type: image/png', 'Content-ID: <logo@example>', 'Content-Transfer-Encoding: base64', '', png, '',
      '--R2--', '',
      '--M2', 'Content-Type: application/pdf; name="a.pdf"', 'Content-Disposition: attachment; filename="a.pdf"', 'Content-Transfer-Encoding: base64', '', Buffer.from('%PDF-1.4 x').toString('base64'), '',
      '--M2--',
    ])],
    ['multipart/mixed: HTML-only with a file (not converted)', message([
      'Content-Type: multipart/mixed; boundary=M3', '',
      '--M3', 'Content-Type: text/html; charset=utf-8', '', html, '',
      '--M3', 'Content-Type: application/octet-stream; name="b.bin"', 'Content-Disposition: attachment; filename="b.bin"', '', 'bytes', '',
      '--M3--',
    ])],
  ];
}

/** Messages with no HTML to convert, which must come through untouched too. */
export const NON_HTML_MESSAGES: ReadonlyArray<[string, Buffer]> = [
  ['an empty source', Buffer.alloc(0)],
  ['headers only', Buffer.from(['From: a@example.com', 'Subject: no body', ''].join(CRLF))],
  ['text only', Buffer.from([...HEAD, 'Content-Type: text/plain; charset=utf-8', '', 'Just text, https://example.com', ''].join(CRLF))],
  ['no content type', Buffer.from(['From: a@example.com', 'Subject: none', '', 'body without headers'].join(CRLF))],
  ['flowed text', Buffer.from([...HEAD, 'Content-Type: text/plain; charset=utf-8; format=flowed', '', 'a long line that ', 'continues here', ''].join(CRLF))],
  ['an attached message', Buffer.from([
    ...HEAD, 'Content-Type: multipart/mixed; boundary=FWD', '',
    '--FWD', 'Content-Type: text/plain', '', 'Forwarding this.', '',
    '--FWD', 'Content-Type: message/rfc822', 'Content-Disposition: attachment; filename="fwd.eml"', '',
    'From: x@example.com', 'Subject: inner', 'Content-Type: text/html', '', '<p>inner html</p>', '',
    '--FWD--', '',
  ].join(CRLF))],
];
