// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';

import { SettingRow } from '../../../../../src/components/settings/SettingRow';
import { cleanup, render } from '../../../../helpers/render';

afterEach(cleanup);

describe('SettingRow', () => {
  // Breaks: in the smallest window (800 wide) a wide control, such as "Remove labels and stop mirroring", lies outside
  // the right edge. A first column that is always 26rem cannot give way; this one can, and is as wide where there is room.
  it('lets the words give way to the control', () => {
    const row = render(<SettingRow title="Mirror" help="What it does"><button>Remove</button></SettingRow>).container.firstElementChild!;
    expect(row.className).toContain('grid-cols-[minmax(0,26rem)_auto]');
    expect(row.className).toContain('items-center');
    expect([...row.children].map((child) => child.textContent)).toEqual(['MirrorWhat it does', 'Remove']);
  });

  it('stands at the top beside a tall control, and needs no help text', () => {
    const row = render(<SettingRow title="Mirror" alignTop>x</SettingRow>).container.firstElementChild!;
    expect(row.className).toContain('items-start');
    expect(row.firstElementChild!.children).toHaveLength(1);
  });
});
