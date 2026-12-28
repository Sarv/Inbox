// @vitest-environment happy-dom
import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanup, render, settle, type Mounted } from '../../../../helpers/render';

import { ELEVEN_AM, email, TEN_AM } from './email-fixture';
import { readerContext } from './reader-views-fixture';

/**
 * Encrypted mail in the chat view. The bubble's own text is the stored
 * placeholder, so without this every bubble says "Encrypted message" and the
 * conversation cannot be read.
 */
vi.mock('@sarv-in/email-chat-view', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  MailChatView: ({ messages, renderFooter }: { messages: readonly { id: string }[]; renderFooter: (message: unknown) => React.ReactNode }) => (
    <div>{messages.map((message) => <div key={message.id} data-bubble={message.id}>{renderFooter(message)}</div>)}</div>
  ),
}));
vi.mock('../../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: ({ html }: { html: string }) => <div data-body>{html}</div> }));
vi.mock('../../../../../src/components/email-detail/EmailMenu', () => ({ EmailMenu: () => null, EmailMenuPopover: () => null }));
vi.mock('../../../../../src/components/InlineReply', () => ({ InlineReply: () => null }));
vi.mock('../../../../../src/components/InlineForward', () => ({ InlineForward: () => null }));
vi.mock('../../../../../src/services/ai-service', () => ({}));
vi.mock('../../../../../src/services/image-cache', () => ({ resolveRefsInHtml: (html: string) => html, populateCacheFromBody: vi.fn() }));
const store = { threadEmails: [{}], threadAccountId: 'acct-b', viewAccountId: null, activeAccountId: 'acct-a', clearSelectedEmail: vi.fn() };
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((select: (state: typeof store) => unknown) => select(store), { getState: () => store, setState: vi.fn() }),
}));

const { ThreadChatView } = await import('../../../../../src/components/email-detail/ThreadChatView');

const open = vi.fn();
const encrypted = (id: string, date: number) =>
  email({ id, date, pgpStatus: 'encrypted', rawBody: 'Encrypted message', cleanBody: 'Encrypted message', contentType: 'text' });
const first = encrypted('m1', TEN_AM);
const plain = email({ id: 'm2', date: TEN_AM + 60, rawBody: '<p>Not a secret at all.</p>', fromAddress: 'bob@acme.example' });
const newest = encrypted('m3', ELEVEN_AM);
const bubble = (view: Mounted, id: string) => view.find(`[data-bubble="${id}"]`)!;

beforeEach(() => {
  open.mockReset().mockImplementation(async (id: string) => ({
    ok: true, wasEncrypted: true, signature: { status: 'none' }, contentType: 'html', body: `<p>secret of ${id}</p>`, attachments: [],
  }));
  (window as unknown as { electronAPI: unknown }).electronAPI = { pgp: { open, onUnlocked: () => () => {} } };
});
afterEach(cleanup);

describe('encrypted mail in the chat', () => {
  // Breaks: an encrypted conversation cannot be read in the chat, and nothing says where it can.
  it('opens the newest by itself and the others on request, each from its own account', async () => {
    const view = render(<ThreadChatView ctx={readerContext([first, plain, newest])} />);
    await settle();
    expect(open.mock.calls).toEqual([['m3', 'acct-b']]);
    expect(bubble(view, 'm3').textContent).toContain('secret of m3');
    expect(bubble(view, 'm3').querySelector('[data-pgp-badge]')?.textContent).toBe('Encrypted');
    expect(bubble(view, 'm2').textContent).toBe('');

    const show = bubble(view, 'm1').querySelector('button')!;
    expect(show.textContent).toBe('Show message');
    act(() => show.click());
    await settle();
    expect(bubble(view, 'm1').textContent).toContain('secret of m1');
    expect(open).toHaveBeenCalledTimes(2);
  });

  // Breaks: the bubble of an answer that just went out encrypted has an empty
  // white box and no mark, and sending it closes the message it answers.
  it('marks an answer sent a moment ago, and leaves the message it answers open', async () => {
    const sent = { ...encrypted('sent-1798050558438-abc123xyz', ELEVEN_AM + 60), rawBody: '<p>Fine.</p>', contentType: 'html', sentFiles: [{ filename: 'plan.txt', size: 12, type: 'attachment' }] } as typeof newest;
    const view = render(<ThreadChatView ctx={readerContext([first, newest, sent])} />);
    await settle();
    expect(open.mock.calls).toEqual([['m3', 'acct-b']]);
    expect(bubble(view, 'm3').textContent).toContain('secret of m3');
    const box = bubble(view, sent.id);
    expect(box.querySelector('[data-pgp-badge="good"]')?.textContent).toBe('Encrypted');
    expect(box.textContent).toContain('plan.txt');
    expect(box.querySelector('button')).toBeNull();
  });

  // Breaks: a locked key puts a passphrase form into every bubble, each taking the keyboard.
  it('asks for the passphrase in one bubble only', async () => {
    open.mockResolvedValue({ ok: false, code: 'locked', error: PGP_FAILURE_MESSAGE });
    const view = render(<ThreadChatView ctx={readerContext([first, newest])} />);
    await settle();
    expect(view.all('[aria-label="Key passphrase"]')).toHaveLength(1);
    expect(bubble(view, 'm3').querySelector('[aria-label="Key passphrase"]')).not.toBeNull();
  });
});
