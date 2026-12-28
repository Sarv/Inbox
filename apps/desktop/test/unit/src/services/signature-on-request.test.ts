// @vitest-environment happy-dom
// Signature detection parses mail HTML with DOMParser.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { detectSignature } from '../../../../src/services/ai-service';

// The background signature checks are gone (sync-slice.test.ts), so the reader's
// "Detect Signature" is the only one left. Real settings and AI service here; only
// the network and the preload bridge are fakes.

const fetchMock = vi.fn();

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('sarvinbox-ai-settings', JSON.stringify({
    providers: [{ id: 'p1', name: 'Test', type: 'custom', apiKey: 'k', model: 'm', baseUrl: 'https://ai.example.test/v1', isDefault: true }],
  }));
  fetchMock.mockReset().mockImplementation(async () => new Response(
    JSON.stringify({ choices: [{ message: { content: '{"hasSignature":false,"htmlSelector":null}' } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ));
  vi.stubGlobal('fetch', fetchMock);
  Object.assign(window, { electronAPI: { signatures: { getByEmail: vi.fn(async () => ({ success: true, data: null })), save: vi.fn() } } });
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Breaks: "Detect Signature" answers "none" without looking, for a user who only chose
// not to have signatures folded away in List view.
it('looks for one too when signatures are not hidden in messages', async () => {
  localStorage.setItem('sarvinbox-ai-features', JSON.stringify([{ id: 'signature-detection', enabled: false }]));
  await detectSignature('<p>Please see the plan.</p><section data-x="1">Jane Doe, Example Ltd</section>', 'jane@sender.example', 'e1');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

// Breaks: the user's own "Detect Signature" answers "none" while AI Assist is off,
// although what the user starts keeps working (AI Assist is about the background).
it('asks the AI when the user starts it, with AI Assist off too', async () => {
  localStorage.setItem('sarvinbox-agent-config', JSON.stringify({ enabled: false }));
  await detectSignature('<p>Please see the plan.</p><section data-x="1">Jane Doe, Example Ltd</section>', 'jane@sender.example', 'e1');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain('Please see the plan.');
});
