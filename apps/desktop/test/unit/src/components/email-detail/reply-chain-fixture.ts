// A long reply chain: every message quotes the whole conversation before it.
//
// The shape that froze the reader for ~50 s: 56 messages, the newest 2.7 MB,
// ~76 MB of HTML across the thread, because each reply carries all of the
// history (Gmail-style `gmail_quote` nesting). Shared so the suites that guard
// the per-message work on open (the security assessment, the inline-image walk,
// the quote strip) build the same thread instead of each inventing one.
import type { EmailRecord } from '@sarvinbox/core';

import { email, TEN_AM } from './email-fixture';

/** Passed SPF, DKIM and DMARC — the honest case, where the link checks decide the level. */
export const AUTH_PASS = JSON.stringify({ spf: 'pass', dkim: 'pass', dmarc: 'pass', overall: 'pass' });

/** A tiny inline PNG, quoted (like everything else) by every later reply. */
export const INLINE_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const PEOPLE = [
  { name: 'Alice Chen', address: 'alice@acme.example', domain: 'acme.example' },
  { name: 'Bob Ray', address: 'bob@partner.example', domain: 'partner.example' },
];

export interface ReplyChainOptions {
  /** Characters of new text each reply adds before quoting the rest. Default 600. */
  replyChars?: number;
  /** Id prefix, so suites sharing a module-level memo never share ids. Default `chain`. */
  idPrefix?: string;
  /** Whether message `index`'s body has been downloaded (an undownloaded row has none). Default: every body. */
  bodyLoaded?: (index: number) => boolean;
}

/** The HTML of the first `count` messages, oldest first, each quoting all before it. */
export function replyChainBodies(count: number, replyChars = 600): string[] {
  const bodies: string[] = [];
  let history = '';
  for (let index = 0; index < count; index += 1) {
    const who = PEOPLE[index % PEOPLE.length];
    const previous = PEOPLE[(index + PEOPLE.length - 1) % PEOPLE.length];
    const text = `Reply ${index}: ${'we went through the numbers again and '.repeat(Math.ceil(replyChars / 38))}`.slice(0, replyChars);
    const own = [
      `<div dir="ltr"><p>${text}</p>`,
      // One link on the sender's own domain, one elsewhere: the link checks
      // have real work in every message, as they do in real mail.
      `<p><a href="https://${who.domain}/doc/${index}">https://${who.domain}/doc/${index}</a> and `,
      `<a href="https://cdn.tracker.example/deck/${index}">the deck</a></p>`,
      index === 0 ? `<p><img src="${INLINE_IMAGE}" alt="logo"></p>` : '',
      '</div>',
    ].join('');
    const quote = history
      ? `<div class="gmail_quote"><div class="gmail_attr">On Tue, ${previous.name} &lt;${previous.address}&gt; wrote:</div>`
        + `<blockquote class="gmail_quote" style="margin:0 0 0 .8ex;border-left:1px #ccc solid;padding-left:1ex">${history}</blockquote></div>`
      : '';
    history = own + quote;
    bodies.push(history);
  }
  return bodies;
}

/** The thread as stored rows, oldest first (dates ten minutes apart). */
export function replyChain(count: number, options: ReplyChainOptions = {}): EmailRecord[] {
  const prefix = options.idPrefix ?? 'chain';
  const loaded = options.bodyLoaded ?? (() => true);
  return replyChainBodies(count, options.replyChars).map((body, index) => {
    const who = PEOPLE[index % PEOPLE.length];
    return email({
      id: `${prefix}-${index}`,
      messageId: `<${prefix}-${index}@${who.domain}>`,
      date: TEN_AM + index * 600,
      fromName: who.name,
      fromAddress: who.address,
      authStatus: AUTH_PASS,
      rawBody: loaded(index) ? body : '',
      cleanBody: loaded(index) ? `Reply ${index}` : '',
      contentType: 'html',
      tags: '|INBOX|',
    } as Partial<EmailRecord> & { id: string });
  });
}

/** `thread` with message `index`'s body arrived — a new row object, as the store's fetchEmailBody makes. */
export function withBodyLanded(thread: readonly EmailRecord[], full: readonly EmailRecord[], index: number): EmailRecord[] {
  return thread.map((row, at) => (at === index ? { ...row, rawBody: full[index].rawBody, cleanBody: full[index].cleanBody } : row));
}
