import { describe, it, expect } from 'vitest';

import { AI_REQUEST_TIMEOUT_CODE, classifyAIError, providerErrorBody } from '../../../src/utils/ai-error';
import { BearerUnavailableError } from '../../../src/utils/bearer-retry';

// This classifier decides, after AI categorization stops mid-run, whether to show
// the user a "Fix your provider" banner (terminal) or silently auto-restart
// (transient). Both mistakes are bad: a transient error marked terminal nags the
// user about a network blip and leaves AI off; a terminal error marked transient
// spins a retry loop forever against an invalid key or an empty wallet.

const withStatus = (message: string, status: number) => Object.assign(new Error(message), { status });

describe('classifyAIError — Sarv CAI specifics take precedence', () => {
  // The provider's own guidance is far more actionable than "auth failed", so the
  // CAI checks must run before the generic 401/403 handling.
  it('surfaces the "link your CAI org" guidance and wins over a 403 status', () => {
    const info = classifyAIError(withStatus('cai_account_required', 403));
    expect(info.kind).toBe('auth');
    expect(info.terminal).toBe(true);
    expect(info.status).toBe(403);
    expect(info.reason).toMatch(/CAI organization/i);
  });

  it('recognises the prose form of the same failure', () => {
    expect(classifyAIError(new Error('This account is not linked to a CAI org')).reason).toMatch(/CAI organization/i);
  });

  it('surfaces the missing-LLM-scope guidance for insufficient_scope / insufficient_role', () => {
    for (const message of ['insufficient_scope', 'insufficient_role']) {
      const info = classifyAIError(new Error(message));
      expect(info.kind).toBe('auth');
      expect(info.terminal).toBe(true);
      expect(info.reason).toMatch(/lacks the required LLM access/i);
    }
  });
});

describe('classifyAIError — credit / billing is terminal', () => {
  it('classifies HTTP 402 as a credit problem', () => {
    const info = classifyAIError({ status: 402 });
    expect(info).toMatchObject({ kind: 'credit', terminal: true, status: 402 });
  });

  it('recognises the provider-specific out-of-credit wordings', () => {
    for (const message of [
      'insufficient_balance',
      'insufficient balance',
      'insufficient_quota',
      'insufficient funds',
      'You exceeded your current quota',
      'Payment Required',
      'billing details required',
      'out of credit',
      'no credit remaining',
      'please add credit',
      'top up your account',
      'topup required',
    ]) {
      expect(classifyAIError(new Error(message)).kind).toBe('credit');
    }
  });

  // ORDERING REGRESSION: OpenAI dresses "you're out of money" up as a 429. If the
  // rate-limit check ran first we would retry forever instead of telling the user.
  it('classifies an out-of-quota 429 as credit (terminal), NOT a rate limit', () => {
    const info = classifyAIError(withStatus('Rate limit reached: insufficient_quota', 429));
    expect(info.kind).toBe('credit');
    expect(info.terminal).toBe(true);
  });

  // Non-Error throws (a rejected string from a fetch wrapper) must classify too.
  it('classifies a non-Error value by its text', () => {
    expect(classifyAIError('insufficient balance').kind).toBe('credit');
  });
});

describe('classifyAIError — auth is terminal', () => {
  it('classifies 401 and 403 as auth', () => {
    expect(classifyAIError({ status: 401 })).toMatchObject({ kind: 'auth', terminal: true });
    expect(classifyAIError({ status: 403 })).toMatchObject({ kind: 'auth', terminal: true });
  });

  it('classifies an auth-shaped message with no status', () => {
    const info = classifyAIError(new Error('Invalid credentials supplied'));
    expect(info.kind).toBe('auth');
    expect(info.terminal).toBe(true);
    expect(info.status).toBeUndefined();
    expect(info.reason).toMatch(/API key/i);
  });

  // Some SDKs expose `statusCode` rather than `status`; both must be read or a
  // hard 401 silently becomes an "unknown, keep retrying".
  it('reads statusCode as well as status', () => {
    expect(classifyAIError(Object.assign(new Error('nope'), { statusCode: 401 }))).toMatchObject({
      kind: 'auth',
      status: 401,
    });
  });
});

describe('classifyAIError — transient failures keep retrying', () => {
  it('classifies 429 as a rate limit (not terminal)', () => {
    expect(classifyAIError({ status: 429 })).toMatchObject({ kind: 'rate_limit', terminal: false });
  });

  it('classifies an ETHROTTLE code as a rate limit', () => {
    expect(classifyAIError(Object.assign(new Error('slow down'), { code: 'ETHROTTLE' })).kind).toBe('rate_limit');
  });

  it('classifies gateway errors as upstream (not terminal)', () => {
    expect(classifyAIError(withStatus('bad gateway', 502))).toMatchObject({ kind: 'upstream', terminal: false });
    expect(classifyAIError(new Error('503 Service Unavailable')).kind).toBe('upstream');
    expect(classifyAIError(new Error('gateway timeout')).kind).toBe('upstream');
  });

  it('classifies socket / DNS failures as network (not terminal)', () => {
    expect(classifyAIError(new Error('socket hang up'))).toMatchObject({ kind: 'network', terminal: false });
    expect(classifyAIError(new Error('ETIMEDOUT connect'))).toMatchObject({ kind: 'network', terminal: false });
  });

  // Breaks: main's calls fail through Electron's `net.fetch`, which says neither
  // "fetch failed" nor a socket code, so being offline counted against each email and
  // mail was given up unsorted.
  it.each(['ERR_INTERNET_DISCONNECTED', 'ERR_NAME_NOT_RESOLVED', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_TIMED_OUT',
    'ERR_NETWORK_CHANGED', 'ERR_NETWORK_IO_SUSPENDED', 'ERR_PROXY_CONNECTION_FAILED', 'ERR_ADDRESS_UNREACHABLE'])('classifies Chromium\'s net::%s as network', (name) => {
    expect(classifyAIError(new Error(`net::${name}`))).toEqual({
      kind: 'network', terminal: false, status: undefined, reason: 'Could not reach the AI provider (network issue).',
    });
  });

  // Breaks: a Wi-Fi sign-in page or a security program that opens TLS is reported as a
  // plain network problem, and the user looks in the wrong place.
  it.each(['ERR_CERT_AUTHORITY_INVALID', 'ERR_SSL_PROTOCOL_ERROR'])('names a refused certificate (net::%s) apart, and still retries', (name) => {
    const info = classifyAIError(new Error(`net::${name}`));
    expect(info).toMatchObject({ kind: 'network', terminal: false });
    expect(info.reason).toMatch(/securely/);
  });

  // Breaks: the sign-in of the provider cannot be renewed for a moment (offline, asleep,
  // the sign-in server down), and the mail that was waiting pays for it.
  it('classifies a sign-in that could not be renewed now as network', () => {
    const failed = (code: string, message = 'renewal failed') => Object.assign(new Error(message), { code });
    for (const error of [
      failed('TOKEN_REFRESH_NETWORK_ERROR'), failed('REFRESH_DEFERRED_SUSPENDED', 'deferred, the system is suspended'),
      failed('TOKEN_REFRESH_ABORTED'), failed('TOKEN_REFRESH_TIMEOUT'), failed('TOKEN_REFRESH_FAILED', 'renewal failed (500)'),
      new BearerUnavailableError(failed('TOKEN_REFRESH_NETWORK_ERROR')), new BearerUnavailableError(new Error('no token')),
    ]) {
      const info = classifyAIError(error);
      expect(info).toMatchObject({ kind: 'network', terminal: false });
      expect(info.reason).toMatch(/sign-in/);
    }
  });

  // Breaks: a revoked or removed sign-in is retried for ever, and nobody is told that
  // they have to sign in again.
  it('still says the user must act when the sign-in itself is gone', () => {
    for (const code of ['REAUTH_REQUIRED', 'EMPTY_STORED_TOKEN', 'ACCOUNT_NOT_FOUND']) {
      const error = Object.assign(new Error('no session'), { code });
      expect(classifyAIError(error)).toMatchObject({ kind: 'auth', terminal: true });
      expect(classifyAIError(new BearerUnavailableError(error))).toMatchObject({ kind: 'auth', terminal: true });
    }
  });

  // Breaks: a provider call that gave up on its own request budget is reported
  // as a network failure, because "timed out" also matches the connection wording.
  it('classifies the provider call\'s own request timeout as a timeout, ahead of the connection wording', () => {
    const cut = Object.assign(new Error('AI request timed out'), { code: AI_REQUEST_TIMEOUT_CODE });
    expect(classifyAIError(cut)).toMatchObject({ kind: 'timeout', terminal: false, reason: 'The AI provider timed out.' });
    // The same words without the code are still a connection-level failure.
    expect(classifyAIError(new Error('AI request timed out'))).toMatchObject({ kind: 'network', terminal: false });
    // An auth or credit failure is never downgraded by the code.
    expect(classifyAIError(Object.assign(new Error('unauthorized'), { code: AI_REQUEST_TIMEOUT_CODE, status: 401 })).kind).toBe('auth');
  });

  it('classifies HTTP 408 and timeout wording as a timeout (not terminal)', () => {
    expect(classifyAIError({ status: 408 })).toMatchObject({ kind: 'timeout', terminal: false });
    // A non-Error value skips the socket-level predicates and lands on the wording.
    expect(classifyAIError('the operation timed out')).toMatchObject({ kind: 'timeout', terminal: false });
    expect(classifyAIError('request timeout')).toMatchObject({ kind: 'timeout', terminal: false });
  });

  it('classifies a generic 5xx as a server error (not terminal)', () => {
    expect(classifyAIError({ status: 500 })).toMatchObject({ kind: 'server', terminal: false });
    expect(classifyAIError({ status: 599 })).toMatchObject({ kind: 'server', terminal: false });
  });
});

describe('classifyAIError — other 4xx is terminal', () => {
  // A malformed request or a wrong model name will be rejected identically on
  // every retry, so retrying is pure waste — surface it instead.
  it('classifies a non-auth 4xx as a terminal client error naming the status', () => {
    const info = classifyAIError({ status: 400 });
    expect(info).toMatchObject({ kind: 'client', terminal: true, status: 400 });
    expect(info.reason).toContain('HTTP 400');

    expect(classifyAIError({ status: 404 })).toMatchObject({ kind: 'client', terminal: true });
    expect(classifyAIError({ status: 422 })).toMatchObject({ kind: 'client', terminal: true });
  });
});

describe('classifyAIError — unknown falls back to retrying', () => {
  // Default to transient: an unrecognised blip should not permanently disable AI
  // and pester the user with a Fix banner.
  it('classifies an unrecognised error as unknown and NOT terminal', () => {
    const info = classifyAIError(new Error('something odd happened'));
    expect(info).toMatchObject({ kind: 'unknown', terminal: false });
    expect(info.status).toBeUndefined();
    expect(info.reason).toBe('The AI provider request failed.');
  });

  it('mentions the status when there is one it does not otherwise recognise', () => {
    const info = classifyAIError({ status: 300 });
    expect(info).toMatchObject({ kind: 'unknown', terminal: false, status: 300 });
    expect(info.reason).toContain('HTTP 300');
  });

  it('never throws on null, undefined or a non-numeric status', () => {
    expect(classifyAIError(null)).toMatchObject({ kind: 'unknown', terminal: false });
    expect(classifyAIError(undefined)).toMatchObject({ kind: 'unknown', terminal: false });
    expect(classifyAIError({ status: '401' })).toMatchObject({ kind: 'unknown', status: undefined });
  });

  // Every result must be renderable in the banner — an empty reason would show a
  // blank "AI is inactive" strip.
  it('always returns a non-empty reason', () => {
    const samples: unknown[] = [null, 'x', new Error('y'), { status: 402 }, { status: 429 }, { status: 400 }];
    for (const sample of samples) {
      expect(classifyAIError(sample).reason.length).toBeGreaterThan(0);
    }
  });
});

// Breaks: a provider's own error text (it can quote the prompt, which is the
// user's mail) reaches the window through main or a direct request; or the one
// known code and the sentence that say what to do are lost with it.
describe('providerErrorBody — what stands in for a provider\'s error body', () => {
  it('keeps a known code and the classifier\'s sentence, and nothing else of the body', () => {
    expect(JSON.parse(providerErrorBody(402, '{"error":"insufficient_balance","message":"SENTINEL"}')))
      .toEqual({ error: 'insufficient_balance', error_description: classifyAIError({ status: 402 }).reason });
    expect(JSON.parse(providerErrorBody(500, '{"error":"SENTINEL_code","message":"SENTINEL"}')))
      .toEqual({ error_description: classifyAIError({ status: 500 }).reason });
  });

  // Breaks: a refused request whose reply quotes the user's draft ("billing",
  // "top up", "timeout") tells them their credits ran out, or the one code that
  // does say so (OpenAI's, sent as a 429) no longer does.
  it('with codeOnly, words the failure by its status and its code, never by the reply', () => {
    const quoting = (words: string) => JSON.stringify({ error: { message: `Invalid input: "${words}"`, code: 'invalid_value' } });
    for (const words of ['our billing address', 'please top up', 'the timeout', 'insufficient_scope']) {
      expect(JSON.parse(providerErrorBody(422, quoting(words), true)))
        .toEqual({ error_description: classifyAIError({ status: 422 }).reason });
    }
    expect(JSON.parse(providerErrorBody(429, '{"error":{"message":"SENTINEL","code":"insufficient_quota"}}', true)))
      .toEqual({ error: 'insufficient_quota', error_description: classifyAIError({ status: 402 }).reason });
  });

  // Breaks: a server that is not Sarv's answers with an OAuth or CAI word, and the user
  // is told that their Sarv account lacks access or is not linked.
  it('words only Sarv\'s refusal as Sarv\'s', () => {
    for (const code of ['insufficient_scope', 'insufficient_role', 'cai_account_required']) {
      const sentence = (provider?: string) => JSON.parse(providerErrorBody(403, JSON.stringify({ error: code }), false, provider)).error_description as string;
      for (const other of ['custom', 'openai', 'gemini']) expect(sentence(other), code).toBe(classifyAIError({ status: 403 }).reason);
      for (const sarv of ['sarv', undefined]) expect(sentence(sarv), code).toContain('Your Sarv account');
    }
  });

  // A page-sized body: only its head is read, so a hostile one costs nothing.
  it('does not read past the first 64 KB', () => {
    expect(JSON.parse(providerErrorBody(400, `${'x'.repeat(70 * 1024)}insufficient_balance`)))
      .toEqual({ error_description: classifyAIError({ status: 400 }).reason });
  });
});
