// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cleanup, render } from '../../../helpers/render';

const h = vi.hoisted(() => ({ theme: 'light', bodies: [] as Record<string, unknown>[] }));
vi.mock('../../../../src/appearance/use-appearance', () => ({ useResolvedTheme: () => h.theme }));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: (props: Record<string, unknown>) => { h.bodies.push(props); return null; } }));

const { SignaturePreview } = await import('../../../../src/components/SignaturePreview');

afterEach(() => { cleanup(); h.bodies = []; h.theme = 'light'; });

// What breaks if this fails (W2): the signature is a bright white band across a
// dark composer, or its black text cannot be read on the dark ground.
describe('SignaturePreview', () => {
  const HTML = '<p style="color:#000000">Asha Rao</p>';

  it('lies on the composer itself, as written on a light one', () => {
    render(<SignaturePreview html={HTML} />);
    expect(h.bodies[0]).toMatchObject({ html: HTML, transparentCanvas: true, blockRemoteImages: false });
  });

  it('has its dark text lifted on a dark one', () => {
    h.theme = 'dark';
    render(<SignaturePreview html={HTML} />);
    const shown = String(h.bodies[0].html);
    expect(shown).toContain('Asha Rao');
    expect(shown).not.toMatch(/color:\s*#000000/);
    expect(h.bodies[0]).toMatchObject({ transparentCanvas: true });
  });

  it('is nothing without a signature', () => {
    expect(render(<SignaturePreview html="" />).container.innerHTML).toBe('');
    expect(h.bodies).toHaveLength(0);
  });
});
