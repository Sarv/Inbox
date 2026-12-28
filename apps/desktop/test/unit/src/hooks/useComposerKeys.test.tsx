// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useComposerKeys, type ComposerKeysOptions } from '../../../../src/hooks/useComposerKeys';
import { act, cleanup, fire, render, settle } from '../../../helpers/render';

/** Two composers on one screen, as a popup over a conversation with an open draft. */
function Composer({ name, options }: { name: string; options: Partial<ComposerKeysOptions> }) {
  const keys = useComposerKeys({
    minimized: false, sending: false, isAsking: () => false, onSend: () => undefined, onClose: () => undefined, ...options,
  });
  return (
    <div ref={options.minimized ? undefined : keys.rootRef} data-composer={name} tabIndex={-1}>
      <button aria-label={`${name} send`} onClick={() => void keys.send(42)} />
      <button aria-label={`${name} cc`} onClick={keys.revealCc} />
      <button aria-label={`${name} bcc`} onClick={keys.revealBcc} />
      <button aria-label={`${name} to`} onClick={() => keys.focusField('to')} />
      <button aria-label={`${name} edit`} onClick={keys.focusEditor} />
      <button aria-label={`${name} opens`} onClick={keys.focusEditorIfFree} />
      <div data-to-input><input aria-label={`${name} to field`} /></div>
      <div data-cc-input><input aria-label={`${name} cc field`} /></div>
      <div data-bcc-input><input aria-label={`${name} bcc field`} /></div>
      <div className="ProseMirror" contentEditable tabIndex={0} aria-label={`${name} text`} suppressContentEditableWarning />
    </div>
  );
}

const popup = { onSend: vi.fn(), onClose: vi.fn(), onShowTo: vi.fn(), onShowCc: vi.fn(), onShowBcc: vi.fn() };
const inline = { onSend: vi.fn(), onClose: vi.fn(), onShowCc: vi.fn() };
const behind = vi.fn();

const mountBoth = (popupOptions: Partial<ComposerKeysOptions> = {}) => render(
  <>
    <button aria-label="outside" />
    <Composer name="inline" options={inline} />
    <Composer name="popup" options={{ ...popup, ...popupOptions }} />
  </>,
);
const SEND = { key: 'Enter', metaKey: true };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run(); return 0; });
  document.addEventListener('keydown', behind);
});
afterEach(() => {
  document.removeEventListener('keydown', behind);
  cleanup();
  vi.unstubAllGlobals();
});

describe('what has to be settled before a send', () => {
  // Breaks (gaps-2): the message goes out while its encryption is still being
  // checked; or as it was when Send was pressed, not as it is on screen.
  it('sends what is on screen once it is settled, and only once', async () => {
    let settled = (_: boolean) => { /* set below */ };
    const beforeSend = () => new Promise<boolean>((resolve) => { settled = resolve; });
    const old = vi.fn();
    const view = render(<Composer name="popup" options={{ onSend: old, beforeSend }} />);
    fire(view.byLabel('popup text'), 'keydown', SEND);
    fire(view.byLabel('popup send'), 'click');
    await settle();
    expect(old).not.toHaveBeenCalled();

    view.rerender(<Composer name="popup" options={{ ...popup, beforeSend }} />);
    settled(true);
    await settle();
    expect(old).not.toHaveBeenCalled();
    expect(popup.onSend).toHaveBeenCalledTimes(1);
  });

  // Breaks: the message is sent while "Save or discard?" is on screen, and
  // Discard then throws away a mail that has already gone.
  it.each([['the close question', { isAsking: () => true }], ['its own overlay', { closeOverlay: () => undefined }]])(
    'does not send from under %s', async (_name, open) => {
      let settled = (_: boolean) => { /* set below */ };
      const beforeSend = () => new Promise<boolean>((resolve) => { settled = resolve; });
      const view = render(<Composer name="popup" options={{ ...popup, beforeSend }} />);
      fire(view.byLabel('popup send'), 'click');
      view.rerender(<Composer name="popup" options={{ ...popup, beforeSend, ...open }} />);
      settled(true);
      await settle();
      expect(popup.onSend).not.toHaveBeenCalled();
    });

  // Breaks: a send that was called off goes out, or no later one works.
  it('sends nothing when it is called off, and can send again', async () => {
    const beforeSend = vi.fn(async () => true).mockResolvedValueOnce(false);
    const view = render(<Composer name="popup" options={{ ...popup, beforeSend }} />);
    fire(view.byLabel('popup send'), 'click');
    await settle();
    expect(popup.onSend).not.toHaveBeenCalled();
    fire(view.byLabel('popup send'), 'click');
    await settle();
    expect(popup.onSend).toHaveBeenCalledExactlyOnceWith(42);
  });
});

describe('which composer a key belongs to', () => {
  // Breaks: Cmd+Enter in a new mail also sends the AI draft that opened by
  // itself in the conversation behind it, which nobody read (compose-1).
  it('sends only the composer that holds the cursor', async () => {
    const view = mountBoth();
    fire(view.byLabel('popup text'), 'keydown', SEND);
    await settle();
    expect(popup.onSend).toHaveBeenCalledTimes(1);
    expect(inline.onSend).not.toHaveBeenCalled();

    fire(view.byLabel('inline text'), 'keydown', { key: 'Enter', ctrlKey: true });
    await settle();
    expect(inline.onSend).toHaveBeenCalledTimes(1);
    expect(popup.onSend).toHaveBeenCalledTimes(1);
  });

  // Breaks: pressing the send keys while reading or in the search box sends an
  // open message the cursor is not in, even when it is the only one open.
  it.each(['the page', 'another control'])('does nothing when the cursor is on %s', async (where) => {
    const view = render(<><button aria-label="outside" /><Composer name="popup" options={popup} /></>);
    const target = where === 'the page' ? document.body : view.byLabel('outside');
    for (const key of [SEND, { key: 'Escape' }, { key: 'c', metaKey: true, shiftKey: true }]) fire(target, 'keydown', key);
    await settle();
    expect(popup.onSend).not.toHaveBeenCalled();
    expect(popup.onClose).not.toHaveBeenCalled();
    expect(popup.onShowCc).not.toHaveBeenCalled();
    // Left for whoever it was meant for.
    expect(behind).toHaveBeenCalledTimes(3);
  });

  // Breaks: a half-written message the user put away at the bottom of the
  // window is sent or closed by a key meant for something else.
  it('does nothing while minimized', async () => {
    const view = mountBoth({ minimized: true });
    fire(view.byLabel('popup text'), 'keydown', SEND);
    fire(view.byLabel('popup text'), 'keydown', { key: 'Escape' });
    await settle();
    expect(popup.onSend).not.toHaveBeenCalled();
    expect(popup.onClose).not.toHaveBeenCalled();
  });
});

describe('sending once', () => {
  // Breaks: a second key press (or a click) while the first is still asking
  // about a forgotten attachment sends the same message twice.
  it('ignores a second send until the first has finished, from the key and the button alike', async () => {
    let finish!: () => void;
    popup.onSend.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const view = mountBoth();
    fire(view.byLabel('popup text'), 'keydown', SEND);
    fire(view.byLabel('popup text'), 'keydown', SEND);
    fire(view.byLabel('popup send'), 'click');
    expect(popup.onSend).toHaveBeenCalledTimes(1);

    await act(async () => { finish(); });
    fire(view.byLabel('popup send'), 'click');
    expect(popup.onSend).toHaveBeenCalledTimes(2);
    expect(popup.onSend).toHaveBeenLastCalledWith(42);
  });

  // Breaks: after a send that threw, the Send button does nothing for good.
  it('can send again after a send that failed', async () => {
    popup.onSend.mockImplementationOnce(async () => { throw new Error('refused'); });
    let api!: ReturnType<typeof useComposerKeys>;
    const Probe = () => { api = useComposerKeys({ ...popup, minimized: false, sending: false, isAsking: () => false }); return null; };
    render(<Probe />);
    await expect(api.send()).rejects.toThrow('refused');
    await api.send();
    expect(popup.onSend).toHaveBeenCalledTimes(2);
  });

  // Breaks: the composer says "Sending…" and a key press sends it again.
  it('does not send while the composer says it is sending', async () => {
    const view = mountBoth({ sending: true });
    fire(view.byLabel('popup text'), 'keydown', SEND);
    await settle();
    expect(popup.onSend).not.toHaveBeenCalled();
  });
});

describe('Escape', () => {
  // Breaks: one Escape closes the composer AND the email behind it, or jumps
  // to the Inbox (ui-consistency-16).
  it('asks this composer to close and goes no further', () => {
    const view = mountBoth();
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { view.byLabel('inline text')?.dispatchEvent(event); });
    expect(inline.onClose).toHaveBeenCalledTimes(1);
    expect(popup.onClose).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    expect(behind).not.toHaveBeenCalled();
  });

  // Breaks: with "Polish with AI" open over the text, Escape closes the whole
  // message and Cmd+Enter sends the version the user was about to change.
  it('closes only the overlay in front of the text, and nothing sends behind it', async () => {
    const closeOverlay = vi.fn();
    const view = mountBoth({ closeOverlay });
    fire(view.byLabel('popup text'), 'keydown', SEND);
    fire(view.byLabel('popup text'), 'keydown', { key: 'Escape' });
    await settle();
    expect(closeOverlay).toHaveBeenCalledTimes(1);
    expect(popup.onClose).not.toHaveBeenCalled();
    expect(popup.onSend).not.toHaveBeenCalled();
  });

  // Breaks: Escape in the Save / Discard question answers it and asks again.
  it('leaves the keyboard to the Save / Discard question while it is up', async () => {
    const view = mountBoth({ isAsking: () => true });
    fire(view.byLabel('popup text'), 'keydown', { key: 'Escape' });
    fire(view.byLabel('popup text'), 'keydown', SEND);
    await settle();
    expect(popup.onClose).not.toHaveBeenCalled();
    expect(popup.onSend).not.toHaveBeenCalled();
  });
});

describe('Cc, Bcc and the cursor', () => {
  // Breaks: Cmd+Shift+C in the popup opens, or focuses, the reply behind it.
  it('opens the row of this composer and puts the cursor in it', () => {
    const view = mountBoth();
    fire(view.byLabel('popup text'), 'keydown', { key: 'C', metaKey: true, shiftKey: true });
    expect(popup.onShowCc).toHaveBeenCalledTimes(1);
    expect(inline.onShowCc).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(view.byLabel('popup cc field'));

    fire(view.byLabel('popup text'), 'keydown', { key: 'b', ctrlKey: true, shiftKey: true });
    expect(popup.onShowBcc).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(view.byLabel('popup bcc field'));
  });

  // Breaks: after clicking "Cc" the button is gone, the cursor is nowhere, and
  // Cmd+Enter in the message just written does nothing.
  it('moves the cursor along when the row is opened with its button', () => {
    const view = mountBoth();
    fire(view.byLabel('popup cc'), 'click');
    expect(document.activeElement).toBe(view.byLabel('popup cc field'));
    fire(view.byLabel('popup bcc'), 'click');
    expect(document.activeElement).toBe(view.byLabel('popup bcc field'));
  });

  // Breaks: a key the composer has no row for is swallowed.
  it('leaves the Bcc keys alone in a composer without a Bcc row', () => {
    const view = mountBoth();
    fire(view.byLabel('inline text'), 'keydown', { key: 'b', ctrlKey: true, shiftKey: true });
    fire(view.byLabel('inline text'), 'keydown', { key: 'b', ctrlKey: true });
    fire(view.byLabel('inline text'), 'keydown', { key: 'x' });
    expect(behind).toHaveBeenCalledTimes(3);
  });

  // Breaks (ui-consistency-1): Tab from the popup's subject, or its autofocus,
  // lands in the reply behind it, and the user types into the wrong message.
  it('focuses its own text, not the first editor on the page', () => {
    const view = mountBoth();
    fire(view.byLabel('popup edit'), 'click');
    expect(document.activeElement).toBe(view.byLabel('popup text'));
  });
});

describe('where the cursor goes when a composer opens', () => {
  // Breaks (W6): a reply box that opens by itself takes the cursor out of the
  // address the user is typing, and the rest of it lands in the reply.
  it('leaves it in a composer that has it, and takes it otherwise', () => {
    const view = mountBoth();
    view.byLabel('popup cc field')!.focus();
    act(() => view.byLabel('inline opens')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(document.activeElement).toBe(view.byLabel('popup cc field'));

    view.byLabel('outside')!.focus();
    act(() => view.byLabel('inline opens')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(document.activeElement).toBe(view.byLabel('inline text'));
  });
});

describe('a field that is opened', () => {
  // Breaks (W28): the field opens and the address typed next goes into the text,
  // or into the other composer on screen.
  it.each([['to', 'onShowTo'], ['cc', 'onShowCc'], ['bcc', 'onShowBcc']] as const)('%s gets the cursor, in its own composer', async (field, shown) => {
    const view = mountBoth();
    fire(view.byLabel(`popup ${field}`), 'click');
    await settle();
    expect(popup[shown]).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(view.byLabel(`popup ${field} field`));
  });
});

describe('a send that is called off', () => {
  // Breaks: "No" to "Send without encryption?" sends it anyway.
  it('sends nothing, and can be sent again', async () => {
    const beforeSend = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValue(true);
    const view = render(<Composer name="popup" options={{ ...popup, beforeSend }} />);
    fire(view.byLabel('popup send'), 'click');
    await settle();
    expect(popup.onSend).not.toHaveBeenCalled();
    fire(view.byLabel('popup send'), 'click');
    await settle();
    expect(popup.onSend).toHaveBeenCalledTimes(1);
  });
});
