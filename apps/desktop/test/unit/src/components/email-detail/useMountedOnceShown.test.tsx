// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';

import { useMountedOnceShown } from '../../../../../src/components/email-detail/hooks/useMountedOnceShown';
import { cleanup, render } from '../../../../helpers/render';

/**
 * When the message card behind the chat is built.
 *
 * What breaks if this goes red: the hidden card is built for every message
 * opened in the chat again (the whole message handed to a frame nobody sees),
 * or a card the reader has used is thrown away when they switch to the chat
 * and back, losing what it held.
 */

const Probe = ({ id, shown, settled }: { id: string | null; shown: boolean; settled?: boolean }) => (
  <span data-mounted={String(useMountedOnceShown(id, shown, settled))} />
);
const mountedOf = (view: ReturnType<typeof render>) => view.container.querySelector('span')!.dataset.mounted;

afterEach(cleanup);

describe('useMountedOnceShown', () => {
  // Breaks: a view never shown is built anyway (the cost this removes).
  it('is not mounted while hidden and never shown', () => {
    expect(mountedOf(render(<Probe id="m1" shown={false} />))).toBe('false');
  });

  // Breaks: the card is missing when the reader asks for it.
  it('is mounted whenever it is shown', () => {
    expect(mountedOf(render(<Probe id="m1" shown />))).toBe('true');
    expect(mountedOf(render(<Probe id={null} shown />))).toBe('true');
  });

  // Breaks: Chat ↔ List throws the card (and its state) away.
  it('stays mounted once shown, while hidden again, for the same message', () => {
    const view = render(<Probe id="m1" shown />);
    view.rerender(<Probe id="m1" shown={false} />);
    expect(mountedOf(view)).toBe('true');
  });

  // Breaks: a card kept for one message is built for the next.
  it('starts over for another message', () => {
    const view = render(<Probe id="m1" shown />);
    view.rerender(<Probe id="m2" shown={false} />);
    expect(mountedOf(view)).toBe('false');
  });

  // Breaks: a card that only stood in while its thread loaded is kept behind
  // the chat that replaced it.
  it('does not keep a view that was shown only while unsettled', () => {
    const view = render(<Probe id="m1" shown settled={false} />);
    expect(mountedOf(view)).toBe('true');
    view.rerender(<Probe id="m1" shown={false} />);
    expect(mountedOf(view)).toBe('false');
  });

  // No message, nothing to keep.
  it('keeps nothing without a message', () => {
    const view = render(<Probe id={null} shown />);
    view.rerender(<Probe id={null} shown={false} />);
    expect(mountedOf(view)).toBe('false');
  });
});
