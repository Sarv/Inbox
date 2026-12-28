// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SectionList } from '../../../../../src/components/email-list/SectionList';
import type { SectionListProps } from '../../../../../src/components/email-list/types';
import { cleanup, render } from '../../../../helpers/render';

// What an Inbox section says while it lists nothing.
//
// What breaks if this file goes red: "No everything else emails" under a heading
// that names no kind of mail (LT-120), or an empty section that cannot be told from
// one that could not be read.
const said = (label: string, filter: string, over: Record<string, unknown> = {}, isSyncing = false) => {
  cleanup();
  const props = {
    sections: [{ section: { id: 's', filter }, label, threads: [], total: 0, ...over }],
    collapsedSections: new Set(), expandedSectionIds: new Set(), sectionMenuId: null, hoveredPaginationId: null, displayEmailsCount: 0,
    renderThread: () => null, onToggleCollapse: vi.fn(), onToggleExpansion: vi.fn(), onSetSectionMenuId: vi.fn(), onSetHoveredPaginationId: vi.fn(), isSyncing,
  } as unknown as SectionListProps;
  return render(<SectionList {...props} />).container.querySelector('.italic')?.textContent;
};
afterEach(cleanup);

describe('an empty section', () => {
  it('names its kind of mail', () => {
    expect(said('Starred', 'starred')).toBe('No starred emails');
    expect(said('Starred', 'starred', { failed: true })).toBe('Could not load starred emails');
    expect(said('Starred', 'starred', {}, true)).toBe('Checking for starred emails…');
  });
  it('has words of its own when its heading names none', () => {
    expect(said('Everything else', 'everything_else')).toBe('Nothing here');
    expect(said('Everything else', 'everything_else', { failed: true })).toBe('Could not load these emails');
    expect(said('Everything else', 'everything_else', {}, true)).toBe('Checking for emails…');
  });
});
