/**
 * The address a link the user makes in a message or a signature leads to, from
 * what they typed: `example.com` and `anna@example.com` are what people write.
 * Web and mail addresses only, as everywhere a link is opened (main's external
 * link gate). Null for anything else.
 */
export function linkAddressFrom(typed: string): string | null {
  const text = typed.trim();
  if (!text || /\s/.test(text)) return null;
  if (/^[^@/:?#]+@[^@/:?#]+$/.test(text)) return parsed(`mailto:${text}`)?.href ?? null;
  // "example.com:8080" has a colon too, but a port and not a scheme before it.
  const url = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text) ? parsed(text) : parsed(`https://${text}`);
  if (!url) return null;
  if (url.protocol === 'mailto:') return url.pathname.includes('@') ? url.href : null;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // A name without a dot is a word, not a site, unless the user wrote the address out.
  return url.hostname.includes('.') || /^https?:/i.test(text) ? url.href : null;
}

function parsed(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}
