/**
 * Sarv API error type + the ONE parser for Sarv error responses.
 *
 * Every Sarv surface the app talks to — the edge LLM gateway (chat
 * completions) and the OAuth-mounted discovery/wallet endpoints — reports
 * failures with the same JSON shape, so both paths classify them here. This
 * lives in `utils` (framework-agnostic, no Node/Electron/agent imports) so the
 * `agent` and `oauth` modules can share it without either depending on the
 * other.
 */

export type SarvErrorCode =
  | 'invalid_token'        // 401 — access token expired or bad
  | 'cai_account_required' // 403 — user never linked oauth → CAI
  | 'insufficient_scope'   // 403 — app asked for too little at /authorize
  | 'insufficient_role'    // 403 — user's CAI role forbids this action
  | 'insufficient_balance' // 402 — wallet empty
  | 'rate_limit_exceeded'  // 429
  | 'upstream_error';      // anything else

export class SarvApiError extends Error {
  /** Actual request provider; the legacy class remains shared by retry handlers. */
  readonly provider: string;
  readonly status: number;
  readonly code: SarvErrorCode;
  readonly retryAfterSec?: number;
  readonly detail?: unknown;

  constructor(
    message: string,
    opts: { status: number; code: SarvErrorCode; retryAfterSec?: number; detail?: unknown; provider?: string },
  ) {
    super(message);
    this.provider = opts.provider ?? 'sarv';
    this.name = this.provider === 'sarv' ? 'SarvApiError' : 'AIProviderApiError';
    this.status = opts.status;
    this.code = opts.code;
    this.retryAfterSec = opts.retryAfterSec;
    this.detail = opts.detail;
  }
}

/** Codes the app actually branches on; anything else falls back to the status map. */
const KNOWN_CODES: ReadonlySet<SarvErrorCode> = new Set<SarvErrorCode>([
  'invalid_token',
  'cai_account_required',
  'insufficient_scope',
  'insufficient_role',
  'insufficient_balance',
  'rate_limit_exceeded',
]);

/**
 * The error codes a provider's reply may name that the app acts on: the ones
 * above, the two more the window's Sarv CAI mapping reads, and OpenAI's
 * out-of-credit code (which arrives as a 429). An identifier from this list
 * is all of a provider's error body main passes to the window (CASA 6.2.1).
 */
const FORWARDED_PROVIDER_CODES: ReadonlySet<string> = new Set<string>([
  ...KNOWN_CODES,
  'model_not_allowed',
  'app_access_revoked',
  'insufficient_quota',
]);

/**
 * The known error code a provider's error body names (`FORWARDED_PROVIDER_CODES`),
 * or undefined. Reads the shapes providers use: `{ error: "<code>" }` (Sarv,
 * also inside FastAPI's `{ detail: … }`), `{ code }`, and OpenAI's / Gemini's
 * `{ error: { code | type | status } }`. Never returns anything else from the
 * body: its text is the provider's, and can quote the request.
 */
export function providerErrorCode(raw: string): string | undefined {
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return undefined; }
  const root = body as { detail?: unknown } | null;
  const payload = (root && typeof root === 'object' && root.detail && typeof root.detail === 'object' ? root.detail : root) as
    | { error?: unknown; code?: unknown }
    | null;
  if (!payload || typeof payload !== 'object') return undefined;
  const nested = payload.error && typeof payload.error === 'object'
    ? payload.error as { code?: unknown; type?: unknown; status?: unknown }
    : undefined;
  const candidates = [payload.error, payload.code, nested?.code, nested?.type, nested?.status];
  return candidates.find((value): value is string => typeof value === 'string' && FORWARDED_PROVIDER_CODES.has(value));
}

/** Parse a non-2xx response from the Sarv edge / oauth surface and return a
 * ``SarvApiError`` tagged with one of the documented error codes. Handlers
 * should branch on ``err.code`` to decide what to do:
 *
 *   invalid_token         → refresh; if refresh fails, re-authorize
 *   cai_account_required  → send user to CAI onboarding
 *   insufficient_scope    → re-authorize with broader scopes
 *   insufficient_role     → show "contact your CAI admin" (app can't fix)
 *   insufficient_balance  → link to wallet top-up
 *   rate_limit_exceeded   → back off, honor Retry-After
 *
 * Falls back to ``upstream_error`` if the body is not JSON-shaped or the
 * ``error`` field is absent — non-Sarv providers (Gemini, a proxy's HTML error
 * page) land there by design, which keeps caller-side type discrimination
 * uniform.
 * AI transports pass their provider so logs name the actual destination;
 * the default preserves existing Sarv catalog callers and retry contracts.
 */
export async function parseSarvApiError(response: Response, provider = 'sarv'): Promise<SarvApiError> {
  const raw = await response.text().catch(() => '');
  let body: any = undefined;
  try { body = JSON.parse(raw); } catch { /* not JSON */ }

  // FastAPI HTTPException wraps the payload in { detail: { error, message } }.
  const payload = body?.detail ?? body;
  const errCode: string | undefined =
    (typeof payload === 'object' && payload && typeof payload.error === 'string')
      ? payload.error
      : undefined;

  const code: SarvErrorCode = (errCode && KNOWN_CODES.has(errCode as SarvErrorCode))
    ? (errCode as SarvErrorCode)
    : (response.status === 401 ? 'invalid_token'
      : response.status === 402 ? 'insufficient_balance'
      : response.status === 429 ? 'rate_limit_exceeded'
      : 'upstream_error');

  const retryAfterHeader = response.headers.get('retry-after');
  const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) || undefined : undefined;

  // Prefer the server's own message. Otherwise name the status and, when there
  // IS a body, quote a truncated slice of it — that snippet is what identifies
  // an HTML proxy interstitial in the log. Omitted entirely for an empty body
  // so the message never ends in a dangling colon.
  const snippet = raw.trim().slice(0, 200);
  const sarvMessage =
    (typeof payload === 'object' && payload && typeof payload.message === 'string')
      ? payload.message
      : `Sarv API ${response.status}${snippet ? `: ${snippet}` : ''}`;
  // The same transport parses OpenAI, Gemini and custom-server failures. Its
  // compatibility error type must not claim that those requests went to Sarv.
  const label = provider === 'openai' ? 'OpenAI' : provider === 'gemini' ? 'Gemini' : 'AI';
  const providerMessage = typeof payload?.message === 'string' ? payload.message
    : typeof payload?.error?.message === 'string' ? payload.error.message : snippet;
  const message = provider === 'sarv' ? sarvMessage
    : `${label} API ${response.status}${providerMessage ? `: ${providerMessage}` : ''}`;

  return new SarvApiError(message, { status: response.status, code, retryAfterSec, detail: payload, provider });
}
