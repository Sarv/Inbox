import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Extension UI backend. Pinned behaviour:
 *   - a card an extension asks to show reaches the renderer on the notify
 *     channel, sanitised and with its id namespaced by extension,
 *   - a card that cannot be rendered, or has already expired, is dropped with a
 *     warning instead of being forwarded,
 *   - a dismiss carries the SAME namespaced id the notify used, so an extension
 *     can take its own card away and cannot take away anyone else's,
 *   - nothing is sent for a dismiss whose id is unusable,
 *   - a panel request and a message-open request reach their own channels and
 *     carry the extension's id, so the renderer can tell whose request it is,
 *   - a card raised while no window is listening waits for one,
 *   - a message named without its account gets the account it is in.
 */

const h = vi.hoisted(() => ({
  sent: [] as Array<{ channel: string; payload: unknown }>,
  warnings: [] as string[],
  /** Which account holds which message. */
  accountOf: new Map<string, string>(),
}));

// The real sanitiser, imported straight from core SRC: it is pure (no imports of
// its own), and a stub here would let the backend forward something the renderer
// cannot render while the test still passed.
vi.mock('@sarvinbox/core', async () => {
  const uiNotification = await import(
    '../../../../../../packages/core/src/extensions/ui-notification'
  );
  return {
    createLogger: () => ({
      info: () => {},
      warn: (...args: unknown[]) => {
        h.warnings.push(args.join(' '));
      },
      error: () => {},
      debug: () => {},
    }),
    sanitizeExtensionNotification: uiNotification.sanitizeExtensionNotification,
    namespaceNotificationId: uiNotification.namespaceNotificationId,
  };
});

// `sendToWindow` is the only thing this module touches from the Electron side.
vi.mock('../../../../electron/shared', () => ({
  sendToWindow: (channel: string, payload: unknown) => {
    h.sent.push({ channel, payload });
    return true;
  },
  findStorageForEmail: (emailId: string) => h.accountOf.get(emailId) ?? null,
  getAccountIdForStorage: (storage: string | null) => storage,
}));

import {
  EXTENSION_DISMISS_CHANNEL,
  EXTENSION_NOTIFY_CHANNEL,
  EXTENSION_OPEN_MESSAGE_CHANNEL,
  EXTENSION_OPEN_PANEL_CHANNEL,
  HELD_BACK_CARD,
  MAX_HELD_CARDS,
  createExtensionUIBackend,
  dismissHeldBackCard,
  noteWindowGone,
  takeHeldProblems,
} from '../../../../electron/services/extension-ui-backend';

function makeBackend() {
  const sent: Array<{ channel: string; payload: any }> = [];
  const backend = createExtensionUIBackend((channel, payload) => {
    sent.push({ channel, payload });
    return true;
  });
  return { backend, sent };
}

beforeEach(() => {
  h.sent.length = 0;
  h.warnings.length = 0;
  h.accountOf.clear();
  takeHeldProblems(); // whatever an earlier test left waiting, and a window that listens
});

describe('createExtensionUIBackend - notify', () => {
  it('sends a sanitised card on the notify channel', () => {
    // Regression: the card never reaches the renderer, so every extension
    // notification silently does nothing.
    const { backend, sent } = makeBackend();

    backend.notify('otp-code', { id: 'code-1', title: 'Verification code' });

    expect(sent).toHaveLength(1);
    expect(sent[0].channel).toBe(EXTENSION_NOTIFY_CHANNEL);
    expect(sent[0].payload.title).toBe('Verification code');
  });

  it('namespaces the card id by extension and records the extension', () => {
    // Regression: two extensions that both call their card 'code' replace and
    // dismiss each other's notifications.
    const { backend, sent } = makeBackend();

    backend.notify('otp-code', { id: 'code', title: 'A' });
    backend.notify('vip-scoring', { id: 'code', title: 'B' });

    expect(sent.map((entry) => entry.payload.id)).toEqual(['otp-code:code', 'vip-scoring:code']);
    expect(sent[0].payload.extensionId).toBe('otp-code');
  });

  it('drops an unrenderable card with a warning instead of forwarding it', () => {
    // Regression: a malformed object reaches the renderer raw, where it renders
    // as an untitled card that cannot be dismissed.
    const { backend, sent } = makeBackend();

    // Cast away the type: the point is what an extension written in plain
    // JavaScript can actually hand the backend at runtime.
    const send = backend.notify as (extensionId: string, notification: unknown) => void;
    send('otp-code', { id: 'code-1' }); // no title
    send('otp-code', { title: 'No id' });
    send('otp-code', null);
    send('otp-code', 'not an object');

    expect(sent).toHaveLength(0);
    expect(h.warnings).toHaveLength(4);
    expect(h.warnings[0]).toContain('otp-code');
  });

  it('never forwards a card that has already expired', () => {
    // Regression: an expired verification-code card reached the renderer with
    // no expiry and no timeout, so it stayed on screen until closed by hand.
    const { backend, sent } = makeBackend();

    backend.notify('otp-code', {
      id: 'code-1',
      title: 'Verification code',
      fields: [{ label: 'Code', value: '796830', copyable: true }],
      expiresAt: Date.now() - 60_000,
    });

    expect(sent).toHaveLength(0);
    expect(h.warnings).toHaveLength(1);
  });

  it('caps the strings an extension supplies', () => {
    // Regression: an extension with a runaway string occupies the whole window.
    const { backend, sent } = makeBackend();

    backend.notify('otp-code', { id: 'c', title: 'T'.repeat(5_000), body: 'B'.repeat(5_000) });

    expect(sent[0].payload.title.length).toBeLessThanOrEqual(120);
    expect(sent[0].payload.body.length).toBeLessThanOrEqual(240);
  });

  it('defaults to sending through the shared window sender', () => {
    // Regression: the default sender is wired to something that no longer
    // exists, so the app ships a backend that only works in tests.
    const backend = createExtensionUIBackend();

    backend.notify('otp-code', { id: 'code-1', title: 'Verification code' });

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].channel).toBe(EXTENSION_NOTIFY_CHANNEL);
  });
});

describe('createExtensionUIBackend - dismiss', () => {
  it('sends the same namespaced id the notify used', () => {
    // Regression: dismiss sends the raw id, so the renderer never finds the card
    // and it stays on screen until the app is restarted.
    const { backend, sent } = makeBackend();

    backend.notify('otp-code', { id: 'code-1', title: 'Verification code' });
    backend.dismiss('otp-code', 'code-1');

    expect(sent[1].channel).toBe(EXTENSION_DISMISS_CHANNEL);
    expect(sent[1].payload).toEqual({ id: 'otp-code:code-1', extensionId: 'otp-code' });
    expect(sent[1].payload.id).toBe(sent[0].payload.id);
  });

  it('sends nothing when the id is unusable', () => {
    // Regression: an empty id namespaces to a prefix that matches nothing, or
    // worse, to something the renderer treats as a wildcard.
    const { backend, sent } = makeBackend();

    backend.dismiss('otp-code', '');
    backend.dismiss('otp-code', '   ');
    backend.dismiss('', 'code-1');
    backend.dismiss('otp-code', undefined as unknown as string);

    expect(sent).toHaveLength(0);
  });
});

describe('openPanel', () => {
  // Regression: the renderer matches the request against the panels that
  // extension contributes. Dropping the extension id would let any panel id
  // raise any extension's panel.
  it('names the extension alongside the panel', () => {
    const { backend, sent } = makeBackend();

    backend.openPanel!('otp-code', 'codes');

    expect(sent).toEqual([
      { channel: EXTENSION_OPEN_PANEL_CHANNEL, payload: { extensionId: 'otp-code', panelId: 'codes' } },
    ]);
  });

  it('sends nothing without both ids', () => {
    const { backend, sent } = makeBackend();

    backend.openPanel!('otp-code', '');
    backend.openPanel!('', 'codes');

    expect(sent).toHaveLength(0);
  });
});

describe('openMessage', () => {
  // Regression: this is an extension moving the reader somewhere they did not
  // ask to go, so it is logged by extension id — the log is the only record of
  // which extension took over the view.
  it('carries the message and its account, and logs who asked', () => {
    const { backend, sent } = makeBackend();

    backend.openMessage!('otp-code', 'email-1', 'account-1');

    expect(sent).toEqual([
      {
        channel: EXTENSION_OPEN_MESSAGE_CHANNEL,
        payload: { extensionId: 'otp-code', emailId: 'email-1', accountId: 'account-1' },
      },
    ]);
  });

  // The account is optional: an extension that only ever saw an email id from a
  // notification card should not have to invent one.
  it('works without an account id', () => {
    const { backend, sent } = makeBackend();

    backend.openMessage!('otp-code', 'email-1');

    expect(sent[0].payload).toEqual({
      extensionId: 'otp-code',
      emailId: 'email-1',
      accountId: undefined,
    });
  });

  // Regression: the window looks for a message in the active account, so one named without its
  // account did not open when it was in another: the button did nothing.
  it('fills in the account the message is in', () => {
    h.accountOf.set('email-1', 'home');
    const { backend, sent } = makeBackend();

    backend.openMessage!('otp-code', 'email-1');
    backend.openMessage!('otp-code', 'email-1', 'named-by-the-extension');
    backend.notify('otp-code', { id: 'c', title: 'T', emailId: 'email-1' });
    backend.notify('otp-code', { id: 'c', title: 'T', emailId: 'email-1', accountId: 'named-by-the-extension' });
    backend.notify('otp-code', { id: 'c', title: 'T' });

    expect(sent.map((entry) => entry.payload.accountId)).toEqual(['home', 'named-by-the-extension', 'home', 'named-by-the-extension', undefined]);
  });

  it('sends nothing without a message id', () => {
    const { backend, sent } = makeBackend();

    backend.openMessage!('otp-code', '');

    expect(sent).toHaveLength(0);
  });
});

describe('a card about an extension that is not working', () => {
  beforeEach(() => {
    takeHeldProblems();
    noteWindowGone();
  });

  // A card a live window has shown must not come back on its next reload, after the reader
  // has dismissed it. Held only while a push would reach nobody.
  it('is not held once a window is listening and has it', () => {
    const { backend, sent } = makeBackend();
    takeHeldProblems();

    backend.reportProblem?.('old', { id: 'extension-problem', title: 'T', body: 'B' });

    expect(sent).toHaveLength(1);
    expect(takeHeldProblems()).toEqual([]);
  });

  // No window at all, whatever was listening before.
  it('is held when the push reaches no window', () => {
    takeHeldProblems();
    const backend = createExtensionUIBackend(() => false);

    backend.reportProblem?.('old', { id: 'extension-problem', title: 'T', body: 'B' });

    expect(takeHeldProblems()).toHaveLength(1);
  });

  // The window closed on macOS, and a new one is on its way but has not asked yet.
  it('is held again after the window has gone', () => {
    const { backend } = makeBackend();
    takeHeldProblems();
    noteWindowGone();

    backend.reportProblem?.('old', { id: 'extension-problem', title: 'T', body: 'B' });

    expect(takeHeldProblems()).toHaveLength(1);
  });

  // Extensions start before any window exists. A push at that moment reaches nobody, and
  // an extension that stopped working at launch is exactly what must not be lost that way.
  it('is held for a window that is not listening yet', () => {
    const { backend } = makeBackend();

    backend.reportProblem?.('old', { id: 'extension-problem', title: 'Old has a problem', body: 'Node' });

    expect(takeHeldProblems()).toEqual([
      expect.objectContaining({ id: 'old:extension-problem', title: 'Old has a problem', body: 'Node', extensionId: 'old' }),
    ]);
  });

  // The window asks once. Shown twice, a dismissed card comes back on every reload.
  it('is handed over only once', () => {
    const { backend } = makeBackend();
    backend.reportProblem?.('old', { id: 'extension-problem', title: 'T', body: 'B' });

    takeHeldProblems();

    expect(takeHeldProblems()).toEqual([]);
  });

  // A window already open shows it straight away.
  it('is also pushed to a window that is listening', () => {
    const { backend, sent } = makeBackend();

    backend.reportProblem?.('old', { id: 'extension-problem', title: 'T', body: 'B' });

    expect(sent).toEqual([
      { channel: EXTENSION_NOTIFY_CHANNEL, payload: expect.objectContaining({ id: 'old:extension-problem' }) },
    ]);
  });

  // The latest word for each extension, not a stack of old ones.
  it('replaces an earlier one from the same extension', () => {
    const { backend } = makeBackend();
    backend.reportProblem?.('old', { id: 'extension-problem', title: 'T', body: 'first' });
    backend.reportProblem?.('old', { id: 'extension-problem', title: 'T', body: 'second' });
    backend.reportProblem?.('other', { id: 'extension-problem', title: 'T', body: 'third' });

    expect(takeHeldProblems().map((card) => card.body)).toEqual(['second', 'third']);
  });

  it('is dropped when it cannot be drawn', () => {
    const { backend, sent } = makeBackend();
    backend.reportProblem?.('old', { id: '', title: '' });
    expect(takeHeldProblems()).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe('a card raised before anyone could see it', () => {
  beforeEach(() => noteWindowGone());
  const titles = () => takeHeldProblems().map((card) => card.title);

  // Regression: "your trial ends in 3 days", raised while the app was starting, was lost, and
  // the extension had noted it as given, so it was never said again.
  it('waits for the window, and is handed over once', () => {
    const { backend } = makeBackend();
    backend.notify('receipts', { id: 'renewal', title: 'Trial ends in 3 days' });

    expect(titles()).toEqual(['Trial ends in 3 days']);
    expect(titles()).toEqual([]);
  });

  // Regression: a card the reader has seen and closed comes back with the next window.
  it('is not kept once a window is listening', () => {
    const { backend } = makeBackend();
    takeHeldProblems();
    backend.notify('receipts', { id: 'renewal', title: 'Seen' });
    expect(titles()).toEqual([]);
  });

  // Regression: with the window closed on macOS the push reaches nobody.
  it('waits when there is no window to push to, even if one was listening', () => {
    takeHeldProblems();
    createExtensionUIBackend(() => false).notify('receipts', { id: 'renewal', title: 'Later' });
    expect(titles()).toEqual(['Later']);
  });

  // Regression: a code that ran out while nothing was open is shown as if it still worked.
  it('is dropped when its time ran out meanwhile', () => {
    const { backend } = makeBackend();
    const expiresAt = Date.now() + 60_000;
    backend.notify('otp-code', { id: 'old', title: 'Expired code', expiresAt });
    backend.notify('receipts', { id: 'renewal', title: 'Still true' });

    expect(takeHeldProblems(expiresAt + 1).map((card) => card.title)).toEqual(['Still true']);
  });

  // Regression: a card its extension took back while nobody was listening is shown anyway.
  it('is dropped when its extension takes it back', () => {
    const { backend } = makeBackend();
    backend.notify('otp-code', { id: 'code', title: 'Used on another device' });
    backend.notify('vip', { id: 'code', title: "Another extension's" });
    backend.dismiss('otp-code', 'code');
    expect(titles()).toEqual(["Another extension's"]);
  });

  // Regression: a window opened after a day away starts under a pile of cards, or an updated
  // card is shown twice.
  it('keeps only the newest few, and one per card id', () => {
    const { backend } = makeBackend();
    for (let n = 1; n <= MAX_HELD_CARDS + 2; n += 1) backend.notify('receipts', { id: `c${n}`, title: `Card ${n}` });
    backend.notify('receipts', { id: 'c3', title: 'Card 3, corrected' });

    const held = titles();
    expect(held).toHaveLength(MAX_HELD_CARDS);
    expect(held).toEqual(['Card 4', 'Card 5', 'Card 6', 'Card 7', 'Card 3, corrected']);
  });

  // Regression: ordinary cards push out the one saying that an extension stopped working, or
  // bury it: the window puts what it is handed last on top.
  it('never costs a card about an extension that is not working', () => {
    const { backend } = makeBackend();
    backend.reportProblem?.('old', { id: 'extension-problem', title: 'Old has a problem' });
    for (let n = 1; n <= MAX_HELD_CARDS + 2; n += 1) backend.notify('receipts', { id: `c${n}`, title: `Card ${n}` });
    const handedOver = titles();
    expect(handedOver).toHaveLength(MAX_HELD_CARDS + 1);
    expect(handedOver.at(-1)).toBe('Old has a problem');
  });
});

describe('the card about extensions that did not start', () => {
  const raise = (backend: ReturnType<typeof makeBackend>['backend']) => backend.reportProblem?.(HELD_BACK_CARD.source, { id: HELD_BACK_CARD.id, title: 'Extensions did not start' });

  // Regression: the user turned them on again and the notice stays on screen, or comes back with the next window.
  it('is taken off the screen by the id it was shown with, and out of the waiting ones', () => {
    const { backend, sent } = makeBackend();
    raise(backend);
    dismissHeldBackCard((channel, payload) => { sent.push({ channel, payload }); return true; });
    expect(sent.map(({ channel, payload }) => [channel, payload.id])).toEqual([[EXTENSION_NOTIFY_CHANNEL, sent[0].payload.id], [EXTENSION_DISMISS_CHANNEL, sent[0].payload.id]]);

    noteWindowGone();
    raise(backend);
    backend.reportProblem?.('old', { id: 'extension-problem', title: 'Old has a problem' });
    dismissHeldBackCard();
    expect(takeHeldProblems().map((card) => card.title)).toEqual(['Old has a problem']);
  });

  // Regression: an extension takes back the card that says it is broken, before anybody has seen it.
  it('is the only one that can be taken back while it waits', () => {
    const { backend } = makeBackend();
    noteWindowGone();
    backend.reportProblem?.('old', { id: 'extension-problem', title: 'Old has a problem' });
    backend.dismiss('old', 'extension-problem');
    expect(takeHeldProblems().map((card) => card.title)).toEqual(['Old has a problem']);
  });
});
