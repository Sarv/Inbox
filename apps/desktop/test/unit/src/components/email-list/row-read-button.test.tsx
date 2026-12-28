// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CompactThreadRow } from '../../../../../src/components/email-list/CompactThreadRow';
import { ThreadCard } from '../../../../../src/components/email-list/ThreadCard';
import type { ThreadRowProps } from '../../../../../src/components/email-list/types';
import { buildThreads } from '../../../../../src/utils/thread-utils';
import { emailRecord } from '../../../../helpers/email-fixtures';
import { cleanup, fire, render, settle, type Mounted } from '../../../../helpers/render';

/**
 * The envelope button of a list row.
 *
 * What breaks if this file goes red: a bold conversation whose newest message is
 * my own reply offers "Mark as unread", and pressing it to get rid of the bold
 * marks more mail unread instead.
 */
vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({ CategoryBadges: () => null, applyEmailCategories: vi.fn() }));

const onToggleRead = vi.fn();
const props = (tags: string[]): ThreadRowProps => ({
  thread: buildThreads(tags.map((tag, i) => emailRecord({ id: `m${i}`, threadId: 't', date: 100 + i, tags: tag })))[0]!,
  actions: { onThreadClick: vi.fn(), onToggleSelection: vi.fn(), onToggleStar: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(), onToggleRead, onSnooze: vi.fn(), onUnsnooze: vi.fn() },
  uiState: { selectedEmailId: null, highlightedEmailId: null, selectedThreadIds: new Set<string>(), showImportanceMarkers: false, viewingSnoozed: false, countdownTick: 0 },
  hoverActions: { setHoveredThreadId: vi.fn(), setSnoozeDropdownThreadId: vi.fn() },
  isHovered: true, showSnoozeDropdown: false, snippetLines: 0,
});

beforeEach(() => {
  onToggleRead.mockReset();
  (window as unknown as Record<string, unknown>).electronAPI = { ai: { getCategoryDefinitions: async () => ({ success: true, data: [] }), getEmailCategoriesBatch: async () => ({ success: true, data: {} }) } };
});
afterEach(() => { cleanup(); delete (window as unknown as Record<string, unknown>).electronAPI; });

describe.each([['the wide row', CompactThreadRow], ['the card', ThreadCard]])('%s', (_name, Row) => {
  it.each([
    ['unread mail I have answered', ['|INBOX|', '|Sent|read|'], false],
    ['unread mail', ['|INBOX|read|', '|INBOX|'], false],
    ['read mail', ['|INBOX|read|', '|Sent|read|'], true],
  ])('takes the bold away from %s, or puts it back', async (_case, tags, isRead) => {
    const view = render(<Row {...props(tags as string[])} />);
    await settle();
    fire(view.find('svg.lucide-mail')!.closest('button'), 'click');
    expect(onToggleRead).toHaveBeenCalledWith('m1', isRead, expect.anything());
  });

  // THE regression (R-34, D3): "rahul@partner.exa…  , Draft", a comma alone after a name that is cut.
  it('writes "Draft" beside the name, with no comma between', () => {
    const view = render(<Row {...props(['|INBOX|read|', '|Drafts|draft|read|'])} />);
    const mark = view.all('span').find((el) => el.textContent === 'Draft')!;
    expect(mark.className).toMatch(/\bml-/);
    expect(mark.previousElementSibling!.className).toContain('truncate');
    expect(view.all('span').some((el) => el.textContent === ',')).toBe(false);
  });

  // THE regression (5-20): the snooze key on the highlighted row showed nothing,
  // and its menu came up later, when the pointer reached that row.
  it('shows its buttons while its snooze menu is open, with the pointer elsewhere', () => {
    const at = { ...props(['|INBOX|']), isHovered: false };
    const actions = (view: Mounted) => view.find('svg.lucide-archive')!.closest('[class*="z-10"]')!.className;
    const view = render(<Row {...at} />);
    expect(actions(view)).toContain('pointer-events-none');
    view.rerender(<Row {...at} showSnoozeDropdown />);
    expect(actions(view)).not.toContain('pointer-events-none');
    expect(view.find('[role="dialog"][aria-label="Snooze until"]')).not.toBeNull();
  });
});
